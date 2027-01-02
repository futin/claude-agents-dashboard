# git-sync — design

Status: design approved in conversation on 2026-09-24 (approach A of three, all three sections); this file is the written spec the implementation plan
argues from. It lives beside the skill, as `preload-audit/references/design.md` does, because it describes the skill and travels with it.

## 1. Problem

Two machines — the mac (company subscription) and the WSL2 box (personal) — push to the same remotes. Every couple of days a repo gets a manual chore:
commit what is lying around, get back to the trunk, delete branches that are done, check the trunk is green, push. Done by hand, the chore skips the parts
that bite in a two-machine setup: the other box may have pushed the trunk since, a remote branch missing locally may be the other box's live work, a branch
that was never pushed and a stash are both invisible to the other box, `git branch --merged` does not see squash or rebase merges so finished branches
linger forever, and worktrees left by `backlog-orchestrate` pin branches that cannot be deleted while they exist.

## 2. Goals and non-goals

Goals:

- One command, `/git-sync`, run inside one repo, that ends with: the trunk checked out, synced with origin, verified, and pushed when allowed; every
  branch that is not provably merged still present unless the user chose to drop it, one by one or with `--source github`, which drops every branch whose
  GitHub issue is done (§5, R66), saving the uncommitted files of their worktrees first (R77); nothing lost silently.
- The user is interrupted once — a single decision round asked through AskUserQuestion, answerable from a phone — and everything after it runs unattended.
- Every destructive action is proven safe twice: when the survey classifies it, and again immediately before it runs.
- Works identically on both machines: paths from `os.homedir()` where needed, run state kept in `.git/`, nothing machine-specific committed.
- Zero dependencies, Node ≥ 22.12, `node --test`, same shape as `preload-audit` and `docs-sync`.

Non-goals (each weighed and set aside):

- Sweeping several repos in one run. Scope is the current repo; a sweep can later be a loop over the same script.
- Syncing `~/claude-global`. `sync.sh push|pull` stays the tool for that; run inside `claude-global`, this skill treats it like any other repo.
- Fixing red checks, resolving rebase conflicts, or force-pushing anything. Each of those stops the run and is reported.
- GitLab MR state (`glab`), issue trackers other than GitHub's, tags, submodules, `git gc`. Downgraded repos (§6) get local-only triage instead.

## 3. Home and layout

```
skills/git-sync/
  SKILL.md                  procedure: run the tool, own the judgement steps, ask the decision round, report
  tools/git-sync.mjs     deterministic engine, one subcommand per phase, JSON on stdout
  tools/bounded-run.mjs  supervisor for the engine's children that have a time limit (§9)
  test/*.test.mjs           node:test suite, one file per area, sharing the test/world.mjs fixture
  references/design.md      this file
```

Run state lives in `<git-common-dir>/git-sync/` of the target repo — never committed, never synced, per machine: `plan.json`, `verify.json`, check logs,
`deleted.log`, `last-report.md`, `install-pending`. Preflight clears it at the start of a run, all but the last three.

## 4. Flow

| # | Phase | Owner | Behaviour |
| --- | --- | --- | --- |
| 0 | Preflight | script | Refuse (`ok:false`, `stop`) when a rebase, merge, cherry-pick or bisect is in progress, a file has an unresolved conflict (`unmerged-files`, R84), HEAD is detached, there is no `origin` remote, the trunk cannot be determined, or another worktree has it checked out (`trunk-held`). Record the start branch and start HEAD SHA. |
| 1 | Commit | script + model | Only when the tree is dirty. `stage-scan` stages everything and scans it (§8). A hit leaves the index as it was and nothing is committed (R59). Otherwise the model writes one conventional-commit message from the staged stat and commits on the current branch. |
| 2 | Sync trunk | script | `fetch --prune origin`, since no phase reads another remote; check out the trunk; rebase it onto the fetched `origin/<trunk>` (never `git pull`), unless it already holds that. A conflict runs `rebase --abort` and stops; an abort that fails stops as `abort-failed`, and a rebase git refuses to start as `rebase-refused`. A rebase that did not keep what a merge commit holds is taken back and stops as `merge-not-kept` (R76). A trunk that cannot be checked out stops as `checkout-failed`. A fetch failure stops — classifying against a stale origin is unsafe. |
| 3 | Survey | script | Classification (§5) plus detected checks (§9) and the push rules (§6). It changes no ref, worktree or index. With `--source github` it also checks the dirty worktrees of a done branch (§5) on a temporary copy of each index and an object quarantine, which it removes, and stores nothing. |
| 4 | Decision round | model + script | Every question at once (§7), as `survey` pre-chunked them; `plan` turns the answers into `plan.json`. Skipped when nothing needs deciding. |
| 5 | Verify | script | Skipped, with phase 6, when sync was held (R59). Install when needed, run the checks, write `verify.json` keyed to the trunk HEAD SHA, saved after each check (R56). |
| 6 | Push trunk | script | Only when verify is not red for this exact SHA, the trunk is ahead of origin, push is allowed and the trunk is not PR-only (§6). |
| 7 | Apply | script | Execute `plan.json`, re-checking each action first (§10). A dirty worktree of a done branch is saved under `refs/git-sync/saved/` before it goes (§5, R77). |
| 8 | Report | script + model | `report` renders §12; the model relays it as-is. |

The decision round comes before verify on purpose: the user answers early and the long test run plus every change happen afterwards without them. Red checks
block phase 6 only; triage (phase 7) does not depend on the trunk being green. Destructive actions still come last, after the trunk is safe on the remote.

## 5. Branch classification

Local branches and `origin/*` branches are paired by name into one record per branch. The trunk is excluded; remotes other than `origin` are ignored.
`<ref>` below is `origin/<trunk>` after phase 2.

A branch is **merged** when any one proof holds:

| Proof | Catches | Rule |
| --- | --- | --- |
| M1 | merge, fast-forward | the tip is an ancestor of `<ref>` |
| M2 | rebase, cherry-pick | `git cherry <ref> <tip>` lists no `+` commit |
| M3 | squash merge | a synthetic commit carrying the tip's tree with the merge-base as its only parent is patch-equivalent to something in `<ref>` (the `git cherry` check again) |
| M4 | merged PR | GitHub only, when `gh` is installed and authenticated: a merged PR whose base is the trunk and whose head SHA equals the current tip, or is an ancestor of it with every commit from head to tip already on `origin/<trunk>` (R39). A tip that diverged from the PR head is not proof. |
| M5 | merged PR that grew after the tip | GitHub only, as M4: a merged PR whose base is the trunk and whose final head has the tip as an ancestor — the PR got more commits after the branch last moved here (R43). The head is fetched from `refs/pull/<n>/head` when this repo lacks it. |
| M6 | work merged through another branch's PR | GitHub only: no PR of the branch's own name proves the tip, but GitHub links the tip itself to a merged PR whose base is the trunk and whose final head is the tip or has it as an ancestor (R74). |
| M7 | a PR into a branch that later reached the trunk | GitHub only: a merged PR whose base is another branch `B` has the tip as its head or below it, and a merged PR of `B` into the trunk has that PR's merge commit at or below its final head. One level only, and nothing while `B` has an open PR of its own (R79). |

A `[gone]` upstream is never proof on its own. Each present tip (local, remote) needs its own proof; M4 and M5 judge each tip against the branch's
merged PRs separately, and M6 is asked only for a tip they leave unproven, so a local tip M5 proves and a remote tip at the PR head that M3 or M4 proves make a
merged branch (R42, R43). M7 is asked after M6, of the PRs under the branch's own name and those GitHub links to the tip.

A branch no proof holds for is **superseded** (R38) when its work reached the trunk by content alone: every path it changed since its merge-base with
`origin/<trunk>` is identical there (same mode and blob, or absent on both sides for a deletion), or was so in one earlier commit on the trunk's own line that
no later commit says it reverts (R73). A branch with no changed paths at all — an empty
"verification only" commit — counts. This catches a squash that also carried other files (M3 misses it) and a tip rebased or amended after its PR merged
(M4 misses it). It is not a merge proof: the branch's commits and messages are not on the trunk, only their end state, so it never joins the merged set.
It is always judged on `origin/<trunk>`, whichever ref the merge proofs use, and offered only when the PR lookup answered (R17, R48).

Buckets, first match wins:

| Bucket | Condition | Outcome |
| --- | --- | --- |
| `protected` | has an open PR (the PR lookup by branch name), is checked out in a locked worktree, or is the current HEAD; or would be one of the three unproven buckets below, on a GitHub remote whose PR lookup gave no answer (R48); or has a copy on `origin` that an open PR uses as its base, or may, and is not `active` (R83) | never offered for deletion |
| `merged` | any of M1–M7 | offered for deletion in one confirmation; one whose worktree is not clean, not idle or, when unstarted (R50), holds a commit found nowhere else is left out, and that worktree is asked about (R75) |
| `superseded` | no merge proof, every unproven tip superseded | asked on its own; the user ticks which to delete; never pushed, never deleted unattended |
| `gone-unproven` | upstream is gone, no proof | asked, whatever its age, labelled "remote deleted, not provably merged" |
| `abandoned` | unmerged, and the newer of its local and remote tip committer dates is older than the stale threshold (default 30 days) | asked; the user picks which to delete |
| `active` | everything else | kept; if local-only or ahead of its upstream, offered for pushing |

The report calls the last three `unmerged` and lets the reason say which one it is (R70): `active` says nothing about anybody working on the branch.

Remote-only branches (on origin, absent locally) go through the same buckets. An `active` remote-only branch is presumed to be the other machine's work and
is never touched and never fetched into a local branch.

Stashes are listed by SHA with age, base branch and changed-file count. Worktrees are listed with branch, clean/dirty and locked state; `git worktree prune`
runs automatically at the start of `apply` (survey stays read-only) because it only clears metadata for worktrees whose directory is already gone.
A clean worktree on a `merged` branch is removed as part of that branch's deletion. A dirty worktree, or one on an unmerged branch, is asked about. A locked
worktree is never touched. A merged branch checked out in a dirty worktree leaves the merged set: it is deleted only if the user chooses to remove that
worktree, or when it is done (below), and kept otherwise. So does an unstarted branch (R50) in a worktree when the two hold a commit found nowhere else.

A worktree is **idle** when nobody made it, committed, switched or reset in it for 24 hours. No standing answer takes one that is not (R75): it is asked about.
The one exception is a done branch whose worktrees are all clean (below).
A worktree that a process of this user has its working directory in is never removed and never offered, and `apply` looks again right before each removal. When
the process check gives no answer, every worktree counts as in use.

A held worktree says by whom (R80): in a record's reason (`a process runs in its worktree: …`, or `issue #N closed, but its worktree is in use: …`), in the
report line of a removal skipped as `worktree-in-use`, and under `## Not asked`. A process reads as `node (pid 41233, 3 days, port 3000)`: its program's name,
never its arguments, which can hold a token; its pid; its age; and its lowest listening TCP port. A fact that cannot be read is left out, and with no name the
word is `process`. At most three are named, the oldest first. The name is the base name of `/proc/<pid>/exe` on Linux and `ps -o ucomm=` on macOS. Claude
Code installs its executable under its version number: such a name is written as `claude` when the file sits in a `claude/versions/` folder or the process was
started as `claude`, and as `process` otherwise. Nothing is decided by any of this, and no process is stopped.

An ignored file counts as a change unless it is under a junk directory (R14), is a file the main tree has at the same path byte for byte, or is at or under a
path in `git-sync.disposable` (R72). An untracked or modified file always counts.

**Issue done** (R66) is a fact beside the bucket, looked up only with `survey --source github`. It is no merge proof: the branch keeps its bucket, and the
report never calls it merged. The issue is the number that is the last `/` segment of the branch name, alone or followed by `-`: `backlog/864`,
`fix/127-probe`, `864`. It has no leading zero and at most nine digits. A segment that starts like a date (`2026-12-01-rerun`) names no issue, and neither does
a number further in (`mongoose-9-upgrade`). A branch is in `issueDoneSet` when all of these hold:

1. The number is an issue, not a pull request, and it is closed as completed, by a person with write access to the repo (R85); not planned and duplicate do
   not count.
2. It was closed at least 24 hours ago.
3. The committer date of each present tip, local and remote, lies between the issue's creation and its closing, both ends included.
4. The branch is not `protected`, GitHub answered whether it has an open PR, and no open PR uses its copy on `origin` as its base (R83).
5. Its bucket is not `merged`, unless it exists locally and a worktree of it is dirty (R77). A merged branch with clean worktrees has its own question, and
   `Keep all` there keeps it.
6. Its worktrees hold nothing back. No process runs in any of them, and whether one does could be told (R75). Where one is dirty, each of them, the clean ones
   too, is idle, an unstarted branch (R50) and its worktrees hold no commit found nowhere else, since the save keeps no reflog, and each dirty one can be saved.

When the issue is closed as completed but its closer has no write access (line 1), or line 2, 3 or 6 fails, the record's `reason` says which. A branch in the
set goes with its worktrees and its copy on
`origin`, which stays in a downgraded repo (§6). It is in no question and not in the unattended preset (§7). A branch that fails a line stays under the other
rules of this section, so the preset still removes an idle dirty worktree of a merged, started one, with no save (R37).

A branch that is only on `origin` passes on that tip alone (R78). It goes with the lease of every remote deletion and the live checks of §10 invariant 3, and
stays when a local branch of its name has appeared since the survey.

**The saved removal** (R77). A dirty worktree of a done branch is saved, then removed. It can be saved only when all of this holds, and an error or a doubt is a
refusal:

- No rebase, merge, cherry-pick, revert, bisect, sequencer run or merge autostash is in progress.
- Every ignored file in it is one that does not count as a change (above).
- There is no unmerged index entry.
- It holds no other repository: no `.git` below its root outside ignored folders (at the root, no other spelling of its case), no gitlink that HEAD does not
  have identically, in the files or the index, no file in a submodule's folder and no repository under the worktree's `modules`.
- No `assume-unchanged` or `skip-worktree` file is there with another content or type than in the index.
- No changed or untracked file was modified after the issue closed; a deleted file is judged by its nearest existing folder.
- The index, and then the files, pass the scan of §8.
- Git can be trusted to see every edit: the worktree is a linked one with its own `.git` file, git reads that folder and no other (`core.worktree`), no tracked
  file on disk has a modification time of 0, nothing is left to add after `add -A` (an edit outside a sparse checkout), and every file name is valid UTF-8.

The save is one commit whose tree is the files, tracked and untracked, whose first parent is the worktree's HEAD and whose second is a commit of its index. It
is held by `refs/git-sync/saved/<branch>/<YYYYMMDD-HHMMSS>` (UTC), with `-2`, `-3` and so on when that name exists. It is built on a copy of the index, so the
worktree and its index are not written. git-sync never pushes, prunes or deletes these refs, so a removal that fails after its save leaves one ref per run.
Accepted limits: files are stored as `git add` stores them, so line-ending conversion and clean filters apply, and the ignored files that do not count as
changes are in neither commit and go with the folder.

`apply` saves and removes in one step. After the checks of §10 it looks into the worktree again, storing its objects, writes the ref and the `saved` line of
`deleted.log`, and reads the worktree once more. It removes it, with `--force`, only when it is still present, unlocked, free of processes, idle and on the
same branch and HEAD with the same number of changes, and its files and index still match the two commits. The worktree is asked about first and the content
compared last, because a second edit to a changed file shows nowhere else. What is written during that comparison, or between it and the removal, is not seen
and is lost.

## 6. Trunk, push and downgraded repos

- Trunk = the branch `origin/HEAD` points at; when that ref is unset, `main`, then `master`; neither → stop.
- When the fetch leaves `origin/HEAD` naming a branch that origin no longer has, as after a rename of the default branch, `sync` asks origin for its default
  branch with `git remote set-head origin --auto` and goes on with that trunk (R68).
- Remote kind comes from the `origin` URL host: `github.com` → github, anything else (GitLab, self-hosted) → other.
- `pushAllowed` = remote kind is github and `git config git-sync.push` is not `false`.
- A repo with `pushAllowed` false is **downgraded**: it still gets commit, sync, verify and local triage, but the trunk is not pushed and **remote branches
  are entirely off-limits** — no remote deletion, no branch pushing, remote-only branches not even listed as candidates. Company remotes hold colleagues'
  branches; this skill must never act on them.
- **PR-only trunk.** `survey` reads the trunk's active rules once, with `gh api repos/<owner>/<repo>/rules/branches/<trunk>` (the endpoint merges every
  ruleset that applies); a `pull_request` rule in the array makes `trunkPrOnly` true, reason `ruleset`. No such rule is `no-rule`, and a non-GitHub
  remote or a downgraded repo answers `not-github` or `downgraded` without calling `gh`, so it is never PR-only. When the answer cannot be had — `gh`
  absent (`gh-absent`), a failed or timed-out call, output that is not a JSON array (`gh-failed`) — the trunk is treated as PR-only: the safe side is a
  push that does not happen. A PR-only trunk is never pushed (`push-trunk` stops with `pr-only`, also when no `ok: true` survey exists this run), and
  the proof ref for every merged-ness check is `origin/<trunk>` rather than the local trunk, since the local commits ahead of origin can never land
  directly: a branch merged only into those is not merged. Local trunk commits ahead of origin are instead offered to the user as a carry (§7).
- Per-repo overrides are local git config, deliberately not a committed file, so a shared repo stays untouched: `git-sync.push`, `git-sync.checks`
  (a shell command replacing discovery), `git-sync.staleDays`, and `git-sync.disposable`, an ignored path from the repo root whose files may go with a removed
  worktree (R72), added once per path with `git config --add`. They are per machine and must be set on each box.

## 7. Decision round

Asked through AskUserQuestion in one sitting, before verify. The tool allows 4 questions per call and 4 options per question, so larger sets use multiSelect
questions spread over consecutive calls, still asked back to back before anything else runs.

| Question | Form |
| --- | --- |
| Delete the merged set | one question: delete all (N branches, M remote copies, K worktrees) / let me pick / keep all |
| Superseded | multiSelect of branch name, age, commits not on `origin/<trunk>`, local/remote presence and why (`all N changed files identical on origin/<trunk>`); ticked = delete, id `superseded:<n>`, answers key `superseded` |
| Abandoned and gone-unproven | multiSelect of branch name, age, commits not on `origin/<trunk>`, local/remote presence; ticked = delete |
| Carry local trunk commits | one question, asked first, only when the trunk is PR-only and ahead of origin: open a PR (push `sync/<trunk>-<YYYYMMDD-HHMM>`, reset the local trunk to `origin/<trunk>`, open the PR) / leave on the trunk. Never answered by `unattended`. |
| Unpushed survivors | multiSelect of local-only or ahead branches; ticked = push with upstream. Not asked in downgraded repos. |
| Each stash | branch it and push / branch it, keep local / drop / keep as stash (push option omitted when downgraded) |
| Each dirty or unmerged worktree | keep / remove, the option naming how many changed files would be lost |

Choosing to delete a branch whose worktree the user keeps is skipped at apply time by invariant 1 and reported as such. An unanswered question means
keep — no destructive or outward action happens without an answer. A session with no AskUserQuestion answers with `survey.unattended` instead (R37): the
merged set goes (`"merged": "all"`), and so does every offered worktree on a merged branch, dirty or not, unless that branch is unstarted (R50) or the
worktree is not idle (R75). `apply` still
keeps one whose merge is not on `origin/<trunk>` (R61). Nothing else is answered, so superseded, abandoned, gone-unproven and unpushed branches, stashes and
unmerged or detached worktrees are kept and asked in prose after the report. A session whose questions nobody was there to answer does the same (R49); a
question the user skipped keeps what it offered.

The `plan` subcommand turns the answers into `plan.json` (the model never writes it): a list of actions — `stash-branch`, `stash-drop`,
`remove-worktree`, `push-branch`, `delete-remote`, `delete-local`, `carry-trunk` — each carrying the tip or stash SHA the survey saw (`expectTip`).
An action on the `merged` basis also carries `proof`, the survey's proof of the very tip it acts on, read from that tip's own `proof` in the record (R42).

With `--source github` the branches of `issueDoneSet`, and their worktrees, are in no question. `survey.auto.issueDone` names them and `plan` folds that answer
in, so the model never writes the key; a name outside the set, or one of the set under another key, is `bad-answers`. Their actions are on the basis
`issue-done`, or `merged` for a merged branch, so that `apply` proves the merge again. `issue` is the number `apply` asks about: an `issue-done` action carries
it, and so does a removal on a merged done branch. `buildPlan` adds `branch` on those removals, whose target is a path, `save: true` on the removal of a dirty
worktree (R77), and `localTip` on `delete-remote`: the surveyed local tip (R66), or null when there was none (R78).

With `--no-questions` (R70) `rounds` and `followups.merged` are empty, `unattended` is `{}`, and `unasked` holds one line per question left out, which the report
prints under `## Not asked`. The other flags' answers in `survey.auto` are unchanged, and `plan` folds them into `{}`.

## 8. Stage and scan

`stage-scan` copies the index, runs `git add -A` on the copy and inspects the staged set there; the copy replaces the index only when the scan is clean
(R44). The same scan covers every commit the engine makes: a stash is scanned before `stash-branch` commits it (R45). `stage-scan` stops, the index
untouched, when it finds:

- secret-shaped paths: `.env*` (except `.env.example`/`.env.sample`), `*.pem`, `*.key`, `id_rsa*`/`id_ed25519*`;
- secret-shaped added lines: private-key headers, AWS access keys, GitHub tokens, Anthropic API keys;
- junk paths: anything under `node_modules/`, `.venv/`, `venv/`, `__pycache__/`, `.DS_Store`, or any file over 10 MB.

Before the add it asks the copy for unmerged entries and stops as `unmerged-files` when there are any: `git add -A` would stage a conflicted file as
resolved, markers included (R84).

The objects `git add` writes go into a quarantine, `<objects>/tmp_objdir-git-sync`, and are moved into the repo's object store only when the scan is clean
(R52). So a refused file leaves no copy in `.git/objects`, and a refused secret cannot be read back by its blob id.

What the add could only store to have it refused is judged before the add and left out of it: a junk directory with no tracked file, and a file over 20 MB that
no attribute converts. The refusal is the one a full add gives (R64).

A deletion is not judged: it adds nothing to a commit, and removing a committed `.env` or `node_modules/` is the cleanup these rules ask for. A rename is
judged by its new name. A path refused by its name is not measured or read, and a file over 10 MB is not read.

What cannot be read stops the scan as `scan-failed` instead of passing: a staged blob missing from the object store, and a file name that is not valid UTF-8,
which cannot be passed back to git. A staged submodule is judged by its path, whatever `diff.ignoreSubmodules` says.

Every other file is read as text, also one git calls binary because of a NUL byte or an attribute such as `*.sql -diff` (R45). A real binary file that
holds, say, a private-key header is therefore refused; the user can still commit it by hand. Accepted limit: a token in UTF-16 text, or inside a
compressed or encrypted file, is not seen.

Output names each hit with its path and reason, never the secret itself, with one entry per junk directory and at most 50 in all (R57). The model additionally
reads the staged stat (names only, not the diff) before writing the message. The commit follows the session's normal attribution rules.

The save of a worktree (§5, R77) judges it by the same rules, the index as it is and then with every file added, on a copy of that worktree's index and in a
quarantine of its own. So a secret or junk file keeps the worktree, and nothing of it reaches the object store. Each look into a worktree has one directory for
both, `<objects>/tmp_objdir-git-sync-save-<pid>-<random>`, which it removes at its end, and the next look removes those of processes that are gone (R82).

## 9. Check discovery

`git-sync.checks` wins when set. Otherwise:

1. Node (`package.json`): package manager from the lockfile (the table below). Run whichever exist, in this order: `typecheck` or `type-check`, `lint`,
   `test`. Root scripts only. Every check runs with `CI=1` so vitest and jest do not enter watch mode.
2. Else a `Makefile` with `lint` / `test` targets.
3. Else pytest when `pytest.ini` exists or `pyproject.toml` has a `[tool.pytest` section — via `uv run` when `uv.lock` exists, else `python3 -m pytest -q`,
   or `python` in its place when PATH has no `python3`. With neither, the check fails with 127 and verify is red.
4. Else no checks: verify records `unverified`, the report says so, and the trunk push is still allowed.

Install runs before the checks when `node_modules` is missing, when the lockfile blob differs between the start HEAD and the synced trunk HEAD — the
start HEAD is what the installed tree most likely matches — or when `install-pending` says an earlier run still owes one (R53). A failed install is red.
The first lockfile present decides the command, which never rewrites it:

| Lockfile | Install |
|---|---|
| `pnpm-lock.yaml` | `pnpm install --frozen-lockfile` |
| `yarn.lock` | `yarn install --frozen-lockfile` |
| `package-lock.json`, `npm-shrinkwrap.json` | `npm ci` |
| `bun.lock`, `bun.lockb` | `bun install --frozen-lockfile` |
| none | `npm install --no-package-lock`: `npm ci` always refuses without a lockfile, and verify must not leave a new one in the tree |

It runs only when the chosen checks came from `package.json`, never beside a `git-sync.checks` override or a Makefile or pytest source that won.
A check still running at the timeout, or one whose backgrounded grandchild keeps its output open past it, is a timeout: red, with its process group killed.

Checks, installs and the git calls that talk to the network run under `tools/bounded-run.mjs`, in a process group of their own. Every 500 ms the
supervisor looks whether git-sync is still its parent; when it is not, it kills the whole group, so stopping git-sync, its session or its routine also
ends a hung test suite (R46). It has a limit of its own, 5 s above git-sync's, and passes output through. The command runs under a second copy of the
script that waits in `spawnSync`, because an async child reports a death by a signal Node has no name for as exit 0. That copy sends the result to the
supervisor over a pipe the command does not inherit. The supervisor's exit code, when nothing kills the supervisor itself:

| What happened | Exit code |
|---|---|
| the command exited by itself | its exit code; the only way to a 0 |
| a signal ended the command | 128 + the signal's number, a plain 128 when Node has no name for the signal |
| the system refused to start the command | 127 |
| a signal ended the second copy before it sent a result | 128 + that signal's number, or a plain 128, by the same rule |
| the second copy failed by itself, or could not be started | not 0 |

Accepted limit: a check that puts its own child into another process group, or leaves one running with its output closed, leaves that child running.

Each check has a 10-minute timeout. Full output goes to a log file; `verify.json` records per check the command, exit code (null after a timeout), duration and
log path, so the model reads a log tail only when a check fails. The phase as a whole has no limit; one that is killed leaves the finished checks behind (R56).
A `.nvmrc` that does not match the active node version is a report warning, never a switch.

## 10. Safety invariants

1. Never delete a branch that is the trunk, the current HEAD, checked out in a worktree that is not being removed in the same action, or `protected`.
2. `delete-local` of a `merged` branch re-proves M1–M7 at apply time; of a `superseded` one, re-proves M1–M3 or superseded on `origin/<trunk>`
   (`not-superseded-on-origin` otherwise); of a user-picked branch, re-checks that the tip still equals `expectTip`. Any failing skips the action. A
   `remove-worktree` of any worktree on a merged branch, dirty or clean, picked or unattended, carries the `merged` basis and re-proves the worktree's HEAD the
   same way, on `origin/<trunk>` (R61). Every action on the `issue-done` basis confirms the issue, its closer and the open PR with GitHub again, and the commit
   date of the
   tip it acts on; without that it is skipped as `issue-not-confirmed` (R66). So does every removal on a branch with a saved one, on either basis (R77).
3. `delete-remote` asks GitHub again, right before the push, whether an open PR uses the branch as its base. With one, or without an answer, the action is
   skipped (`base-of-open-pr`, `pr-base-unknown`), and `delete-local` of that branch is skipped the same way (R83). It also uses a lease on the expected remote
   tip, so a branch the other machine has since pushed to is not deleted. On the `issue-done` basis, where
   nothing proves the commits landed, it first makes the live checks of `delete-local`: the copy on `origin` stays while the main tree or a worktree has the
   branch checked out, or when the local tip moved (R66), or when the survey saw no local branch and one exists now (R78). The `delete-remote` of a merged
   branch with a saved worktree makes the same checks (R77).
4. `push-branch` never forces; a non-fast-forward rejection is reported.
5. Stashes are addressed by SHA, never by `stash@{n}`, because indexes shift as others are dropped. `stash-branch` builds the branch in a temporary detached
   worktree at the stash's base, applies the stash there, scans the result (§8), commits, and drops the stash only after the branch commit exists; a
   conflict or a scan hit keeps the stash and skips. A push left out after a network timeout keeps the stash too (R55).
6. `push-trunk` refuses unless `verify.json` exists for the current trunk HEAD SHA with a status of green or unverified, from a verify that finished
   (R56).
7. Every deleted branch's name and tip SHA is appended to `deleted.log`, and the report prints one `git branch <name> <sha>` recovery line per deleted
   local branch and one `git push origin <sha>:refs/heads/<name>` per deleted remote branch. Every saved worktree adds a `saved` line with the sha of its
   commit.
8. The script waits only on processes it started; it starts no servers and never kills by pattern. When it dies, the process group of a check, an
   install or a network git call it was running is killed at the supervisor's next look, 500 ms apart (§9, with its accepted limit; R46).
9. Apply order: stash actions, worktree removals, branch pushes, remote deletions, local deletions, `carry-trunk`. One failed action does not stop the rest;
   a git network call that times out ends the network part of the run (R55).
10. Re-running the whole skill is always safe; a second run on a tidy repo changes nothing.
11. `carry-trunk` moves the trunk only after its carry branch is on `origin`, only by `reset --keep`, and only when HEAD is the trunk at the surveyed tip.
12. A dirty worktree of a done branch goes, with `--force`, only after its save: a ref written in this run holds its files and index, the worktree still
    matches it, and it is still idle and on its branch (§5, R77).
13. Every removal on a branch that has a saved one is held to the same checks, the clean ones too: the worktree still on that branch, the issue confirmed, and
    24 hours unused (`worktree-used-recently`). When one of them did not run, neither copy of the branch goes (`removal-skipped`): that worktree may have left
    the branch meanwhile, which the check for a checked-out branch cannot see.
14. A plan that could remove edits without the save, or that lacks what the save is checked by, is `bad-plan`: a dirty removal on the `issue-done` basis
    without `save: true`, a `save` that is not `true`, an action that rests on an issue without its number (a removal also without its branch), or a `localTip`
    that is neither null nor a full sha.

## 11. Errors

Every subcommand prints JSON with `ok`. `ok:false` carries `stop` (a machine-readable reason) and `detail`; the skill stops at that phase and reports — it
never works around a stop. One stop ends its phase and not the run: `secret-or-junk-staged` (R59). Named stops: `in-progress-operation`, `detached-head`,
`no-origin`, `no-trunk`, `secret-or-junk-staged`, `fetch-failed`, `rebase-conflict`, `no-upstream`, plus `not-a-repo`, `linked-worktree`, `scan-failed`,
`no-survey`, `bad-answers`, `no-plan`, `bad-plan`, `bad-state`, `trunk-held`, `checkout-failed`, `rebase-refused`, `abort-failed`,
`merge-not-kept` and `unmerged-files` (§15, §16). A rejected
trunk push is reported with its `detail` and not retried; "re-run /git-sync" is suggested only when that `detail` is a non-fast-forward (the other machine
pushed in between), since auth, a protected trunk or a missing `origin/<trunk>` would fail again.
A result that is not a stop carries a `reason` code, which `report` words from the engine's `REASON_TEXT` (R24, R25). Some of them name one case each:
`trunk-moved` is a trunk that moved after the survey, while `tip-moved` is said of a branch only; `network-timeout` is an action not tried because an earlier
network call timed out (R55); `dirty-tree` is `push-trunk` refusing after a held sync (R59); `verify-unfinished` is `push-trunk` refusing a verify that was cut
short (R56); `issue-not-confirmed` is an action on the `issue-done` basis that GitHub did not confirm again: the issue was reopened or closed again too
recently, or by somebody without write access (R85), the tip is outside its time, a PR is open, or there was no answer (R66). The saved removal adds
`worktree-used-recently`; `not-saveable`, with the
failed line of §5 as its `detail`; `save-failed`, a commit or ref that could not be written; `removal-skipped`, a branch copy kept because a removal on it did
not run; and `local-branch-appeared` (R78). Every outcome of a removal after its ref was written, a skip and an error included, carries `saved: {ref, sha}`.
Exit code 1 is not a stop: with `Usage:` on stderr it is a malformed call, and anything else is an engine failure the skill stops on (R33),
recorded in the phase's state file as `engine-failure` (R51).

## 12. Report

Printed in chat and written to `last-report.md`: committed (SHA, message, branch) · trunk (commits pulled, an install that failed or timed out with
its command and log, each check's status, a verify that did not finish, pushed or why not) ·
deleted (branch, bucket, local/remote, recovery line) · kept (branch, bucket, reason) · pushed branches · stashes · not asked (R70) · worktrees · warnings (node version,
unverified, downgraded repo, a PR-only trunk read by the safe default, local trunk commits left unpushed). A PR-only trunk shows in the trunk line as
not pushed; a carry adds the branch and PR URL (or the exact `gh pr create` line to open it by hand) and the `git reset --keep <tip>` that undoes the
trunk move. A branch deleted because its issue is done has `issue #N closed` in the place of the bucket, and the warnings say when the issue check was off and
how many issues got no answer (R66). Under worktrees, a saved one names its ref and prints `git worktree add <path> <sha>` (R77), also when the removal was
skipped or failed, where git refuses that command for as long as the folder exists. In a `--no-questions` run, `not asked` also has a line for every worktree a
process runs in, detached ones and ones on an `active` branch included (R80). `## Not worktrees` lists each folder directly under `<root>/.worktrees/` or
`<root>/.claude/worktrees/` that is no registered worktree and contains none (R81). It is read when the report is written, symlinks and files are left out,
nothing is removed, and the section is absent when there is nothing to list.
The committed list is the one `sync` recorded before and after its rebase, never the pulled commits (R54); a commit of the run whose change
was already on the trunk is marked `already on origin/<trunk>`, and one the rebase dropped whose change is not found there is marked as that.

## 13. Testing

`node:test`. Each case builds its own world in a temp directory: a bare `origin`, clone A (this machine) and clone B (the other machine). `gh` is a PATH
stub returning canned JSON. Commit dates are fixed with `GIT_COMMITTER_DATE`. Cases:

- Merge proofs: fast-forward merge, true merge, rebase merge and squash merge each classify `merged`; squash followed by one more commit on the branch does
  not; an open PR classifies `protected`.
- Relaxed M4 (R39): a PR merged at head H plus one later commit whose change reached the trunk separately — by content or by cherry-pick — is merged; the
  same with the later commit not on the trunk is neither merged nor superseded; a PR merged into another branch proves nothing.
- M5 (R43): a local tip below the final head of a squash-merged PR is merged, the head fetched from `refs/pull/<n>/head` with no ref or FETCH_HEAD
  written; with the remote tip still at that head, each tip keeps its own proof (local M5, remote M3 or M4). An open PR stays `protected`; a PR closed
  unmerged, a PR into another base, a tip with a commit the head lacks, an unfetchable head and a PR number that is not a positive integer prove
  nothing. `apply` re-proves M5 live and keeps the branch when the PR no longer proves it, and `--auto-merged` still asks about the branch's dirty
  worktree.
- Superseded (R38): a docs branch landed byte for byte inside a bigger squash; a tip that diverged from its merged PR's head with all its files on the
  trunk (superseded, not merged); a branch holding one empty commit; a deletion the trunk also made. A file that differs on the trunk keeps the branch
  `active` or `abandoned`; an open PR keeps it `protected`. It gets its own question, never `unattended`, deletes with basis `superseded`, and `apply`
  re-proves it on origin.
- Buckets: gone upstream without proof → `gone-unproven`; unmerged tip 31 days old → `abandoned`, 29 days → `active`; `git-sync.staleDays` overrides
  the threshold; a remote-only branch pushed from clone B is `active` and absent from any delete action.
- Worktrees: a locked worktree is never offered; a dirty worktree is asked about; a clean worktree on a merged branch is removed with it; `prune` clears a
  worktree whose directory was deleted.
- Unpublished merge (R61): with red checks a full unattended run keeps a dirty worktree merged only into the local trunk, with its file and its branch, and a
  picked Remove does the same; once the trunk is on origin both go.
- Unstarted (R50): a full unattended run over a fresh dirty worktree leaves its untracked file on disk, also when `sync` rebased the trunk commit it was cut
  from; a clean one made in the last 24 hours is asked about under every standing answer; with no worktree the branch is in the merged set. A branch whose own
  commit was fast-forward merged is not unstarted; the same branch moved to a newer trunk, or without its reflog, is. So is a branch cut from a feature branch
  that was then squash- or rebase-merged, one whose own commit was dropped, reset, reverted or landed earlier, and one checked out from origin. A squash-merged
  branch whose own commit was amended, rebased, folded into another or had the trunk merged in after it is not.
- Landed work and idle worktrees (`landed.test.mjs`, R71–R75): a merged PR of the branch's own name beats a reflog without its first entry, but not for a tip on
  the trunk; identical and listed ignored files are no changes, an untracked file under a listed path is; content that landed once counts after the trunk moved
  on, not when a later commit reverts it nor when its files never stood there together; a tip in another branch's merged PR goes, local, remote or both, and an
  open, closed or otherwise based PR, a head without the tip and a failed call prove nothing; an unused worktree goes after 24 hours and not at 23, unless a
  file, a reset-away commit or a detached one is in it; a process in the worktree holds it in the survey and in `apply`.
- Stashes: `stash-branch` produces base + one commit with the stash's changes and drops the stash; a conflicting stash is kept; dropping one stash does not
  retarget an action aimed at another. A stash with a `.env` or a token is kept with no branch here or on origin, for both branch answers, and the other
  actions still run; a stash that deletes a committed `.env` is branched.
- Downgraded: an `origin` on a GitLab host yields no `delete-remote`, no `push-branch`, no trunk push; `git-sync.push=false` does the same on GitHub.
- Races: clone B pushes the trunk after A's sync → trunk push rejected and reported; clone B pushes to a branch after A's survey → `delete-remote` lease
  fails and is skipped; the local tip moves after survey → `delete-local` skipped.
- Stops: each preflight refusal; rebase conflict aborted with the tree left clean; fetch failure stops before survey.
- Merge commits on the trunk (R76): a fix inside one stays when origin has nothing new; with news on origin that fix, and a `-s ours` merge, stop with the trunk
  back at its old tip, and a merge of `origin/<trunk>` by hand lets the next run through. A merge with no content of its own is flattened.
- Stage-scan: `.env` staged, a private-key line, `node_modules/` staged, a 10 MB file — each stops and leaves the index as it was before the scan,
  including anything the user had staged by hand; `.env.example` passes. A deleted `.env`, a deleted `node_modules/` file and a rename away from `.env`
  pass; a rename to `.env` stops. A scan killed part-way leaves the index byte-identical, and so does the run after it. 1,000 small files take at most
  20 git launches. A path starting with `:` is still read. Quarantine (R52): three refused scans of a changing 11 MB file leave `git count-objects -v` as it
  was, and a refused token cannot be read by its blob id. A clean scan's loose object and pack both commit and read back, also in a repo whose path holds
  `:` and in a `--shared` clone; an object the repo has is kept; objects that vanish mid-scan are `scan-failed`.
  Before the add (R64), with mode `000` as the sign that git never opened the file: a 25 MB file is `too-large`, with every other file still scanned; the same
  size under a Git LFS filter passes; a committed one that was only touched is no hit; an 11 MB file is judged after the add; an untracked `node_modules/`
  gives the hits, the counts and the order of a full add, and one with a tracked file goes through it. When git refuses the narrowed add, the full one runs. A
  token is found in a file git calls binary, by NUL byte, `-diff`, `binary` or diff driver.
- Unmerged files (R84): a conflicted `stash pop`, `merge --squash` and `checkout -m` stop `preflight` and `stage-scan` with the file named, as does a
  modify/delete conflict, which has no markers, and the index keeps its bytes. A resolved and added file passes, and so does text that quotes markers.
- Checks: discovery and install command per lockfile type, the order typecheck → lint → test, `CI=1` present in the child environment, the config override,
  install triggered by a lockfile change and skipped without one, an install that failed, timed out or was never reached run again by the next run and
  only until it succeeds (R53), `push-trunk` refused after a red verify and after a verify for a different SHA.
- One timeout (R55): four remote deletions with a hanging transport are one `failed` and three `skipped`, one transport is started, and a local deletion in the
  same plan is `done`; a stash is still branched, not pushed and kept. A push that is refused stops nothing. SIGKILL during the second action leaves an
  apply.json with one result, which `report` prints.
- Partial clone (R65), with a limit of 1 s and a download that hangs: `sync` stops with `fetch-failed`, with HEAD, branch and files as before, no `index.lock`
  and no transport left; a rebase that times out is undone and is `rebase-refused`; a survey of 5 branches starts one transport and offers none as merged. With
  downloads that work, `sync` and the survey answer as in a full clone. A full clone gets no limit and one extra git call per directory.
- Batches: 120 branches are 3 `graphql` calls and no `pr list`, with the records of one call per branch; a group that fails, reports `errors` or lacks an
  answer is asked per branch (R62). A squash of 200 files is proven with at most 10 `cat-file` calls, and content with no final newline, a NUL byte, bytes that
  are not UTF-8 or a line like a batch header gives the same verdict. A branch with a worktree, a remote and a local copy is proven once, and again when
  `origin/<trunk>` moves (R63).
- Unfinished verify (R56): SIGKILL during the second of three checks leaves a verify.json with one check, and `push-trunk` refuses it.
- Bounded refusal (R57): 3,000 files under `node_modules/` and a `.env` are two hits, `.env` first, in under 2 KB; 60 secret files are 50 hits and `more: 10`.
- Stopped engine (R46): SIGTERM or SIGKILL to git-sync's group while a check sleeps ends the check and its grandchild within 5 s; SIGKILL does the same
  for a fetch whose transport hangs. Exit codes (§9): the second copy killed by an unnamed signal is 128, never 0.
- Stalled `gh` (R47): with `gh` hanging and 6 branches, 3 calls and 6 `unavailable`; a success or a quick failure starts the count again; 6 quick failures
  are 6 calls. Unread PR status (R48): after three timeouts, with a failing `gh`, with output that is not JSON and with no `gh`, no stale, gone or
  superseded branch is offered, an answer naming one is `bad-answers`, and every ref stays; with an answering `gh` or a GitLab remote it is
  offered. An unfetchable PR head is fetched once for two tips, and after a fetch that timed out no other head is fetched.
- Committed (R54), on a start on the trunk with commits to pull: the pulled ones and an older unpushed one are not listed; the run's own is, by a sha that
  is on the trunk, also after a carry reset the trunk, after `rebase-conflict`, and when its change was already on origin.
  One dropped for a change that origin has reverted since is not marked as on origin, also when an identical block elsewhere in the file still holds it.
- Issue done (R66): each line of §5 has a branch that fails only that line and is kept, one whose issue an outsider closed included (R85). 51 numbers are 2
  calls, an unknown number leaves the answers beside it
  whole, a failed group is not asked again, and a run without the flag makes no issue call and has none of the new keys. An issue reopened, a PR opened, a
  commit, a checkout or an ignored file added between `survey` and `apply`, or while `apply` waits for GitHub, keeps the branch, its worktree and its copy on
  `origin`. One nightly run with all three flags removes an abandoned branch's worktree once, and the run after it plans nothing.
- Saved removal (`saved.test.mjs`, R77): the save holds the files and, as its second parent, the index, and leaves the worktree untouched; each line of §5
  alone keeps worktree and branch and writes no ref; a save that cannot be written removes nothing; a change between the plan, the save and the removal keeps
  the worktree; a removal that did not run keeps both copies of the branch; and a plan that would remove edits without the save is refused.
- Overlapping runs (`saved.test.mjs`, R82): a `survey` or `stage-scan` during each look of `apply` takes nothing from it, two looks share no name, an index
  copy that goes right before a `write-tree` ends as `not-saveable` with no ref, and a killed look's directory goes with the next look, a live one's never.
- A done branch only on `origin` (R78): it goes with its recovery line, and stays on a failed line, a local branch made since the survey, or a downgraded repo.
- Base of an open PR (`base.test.mjs`, R83): kept at `survey` and at `apply`, and with the list unreadable or `gh` absent; a closed PR into the branch holds
  nothing, a downgraded repo asks nothing, and both lookups name `origin`'s repo.
- M7 (`stacked.test.mjs`, R79): proven through the branch's own PR or the commit lookup, asked again by `apply`, and not proven with any line missing.
- Processes (`processes.test.mjs`, R80): name, pid, age and port; no argument ever; a fact that cannot be read is left out. `## Not worktrees` (R81) is in
  `report.test.mjs`.
- Idempotence: a second full run on the result of the first yields an empty plan and no writes.

## 14. Decisions log

Settled in conversation on 2026-09-24, each against its alternatives:

- Scope: current repo only (not a configured list, not an auto-discovered sweep).
- Deletion: proven-merged in one confirm, abandoned by pick (not merged-only, not auto-dropping old branches).
- Red checks: stop the trunk push and report; triage still runs (not a bounded auto-fix, not a full debug hand-off).
- Non-GitHub or no-direct-push repos: detect and downgrade (not refuse, not push anyway).
- Unpushed survivors: list and ask per branch (not push all, not report only).
- Stashes: list and ask per stash (not report only, not always branch).
- Uncommitted work: auto-commit everything with one generated message, behind the stage-scan guard (not propose-and-confirm, not refuse when dirty). Where no
  commit can be made, the files stay and only the trunk waits for them (R59).
- Worktrees: merged and clean go with their branch, the rest asked (not report only, not auto-commit inside them).
- `claude-global`: not bookended by `sync.sh`.
- Cadence: survey first, one decision round, then unattended (not step-by-step asks, not an editable plan file).
- Implementation: SKILL.md plus a deterministic `tools/git-sync.mjs` (not prose-only, not a bash script).
- Name: `git-sync`.

## 15. Refinements made while planning

Each was settled while the implementation plan was written; where one differs from the sections above, this one wins.

- `plan` and `report` are engine subcommands, so the model never hand-writes `plan.json` or the report; it authors only the answers and the commit message,
  and since R41 hands both over stdin, never as a file.
- `survey` emits the decision round pre-chunked: `rounds` (calls of at most 4 questions, in the §7 order) and `followups.merged` (asked only on "let me pick").
- `git worktree prune` moved from survey to the start of `apply`, keeping survey strictly read-only.
- A record is merged only when every present tip — local and remote — is proven; a remote copy the other box moved on keeps the record unmerged.
- New stops: `not-a-repo`, `linked-worktree` (preflight and apply refuse a linked worktree), `dirty-tree` (sync; no longer a stop, R59), `bad-answers` (plan).
- Exit codes: 0 for `ok: true`, 1 for bad arguments (usage on stderr, nothing on stdout) or an engine failure (R33), 2 for a stop. Run state lives under `git-common-dir`, so a linked
  worktree and its main tree share one state dir.
- `push-trunk` not pushing is `ok: true` with a `reason`, never a stop.
- `verify` runs every check even after one fails, so the report shows all of them.
- `GIT_SYNC_CHECK_TIMEOUT_MS` overrides the 10-minute check timeout; it is a test-only hook, not a user setting.
- The git calls that talk to the network — `sync`'s fetch, the PR-head fetch, the trunk push, a branch push and a remote delete — time out after 5 minutes,
  their whole process group SIGKILLed, and fail the way any non-zero exit fails there (#682). `GIT_SYNC_GIT_NET_TIMEOUT_MS` overrides it, a test-only hook.
- `GIT_SYNC_GH_TIMEOUT_MS` overrides the 20-second limit of a `gh` call, a test-only hook.
- A downgraded survey omits remote-only records altogether.
- A deleted remote branch's recovery line is `git push origin <sha>:refs/heads/<name>`.
- `sync` rebases onto the fetched `origin/<trunk>` instead of running `git pull`, so the user's `pull.*` config cannot pick the strategy.
- `stage-scan` returns the staged `stat` along with the staged names, which is all the model reads to write the message.
- Merged deletions, remote as well as local, are re-proven in `apply` against `origin/<trunk>`; a downgraded survey proves against `origin/<trunk>` too,
  where a pushing one proves against the local trunk.

## 16. Implementation rulings

Rulings made while the tasks were implemented that change behaviour this spec describes. Numbers are the plan's own.

- R3 — `not-a-repo` is checked before any subcommand is dispatched, so a wrong cwd is reported as that whatever the subcommand.
- R11 — M2 and M3 also require a whitespace- and mode-exact containment gate (the net `merge-base..tip` diff reverse-applies to the ref's tree); M2 is
  refused when `ref..tip` holds a merge commit. Since 2026-12-27 (#936) the gate also requires that a three-way merge of that diff into the ref changes no
  file: `git apply` takes a hunk at any line where its context fits, so a change that was picked and then reverted passed when the file held an identical
  block elsewhere, and its branch counted as merged.
- R14 — a worktree's `dirty` count includes ignored paths outside a fixed junk list (`node_modules`, `.venv`, `dist`, `build`, `target`, caches …), so
  a worktree holding ignored work is not clean and not in the merged set.
- R15 — M4 counts a merged PR only when its base is the trunk; a PR merged into another branch is not proof the work reached the trunk.
- R16 — `apply` re-proves each tip it deletes on its own (local before `branch -D`, remote before `push --delete`) against `origin/<trunk>`, never
  trusting survey's `proof` label. A proof already made in the same `apply` for the same commits is not made again (R63). The label only decides whether the PR
  lookup may stand in (M4), and since R42 it names the tip the action deletes.
- R17 — a failed `gh` lookup on a GitHub remote makes a record unmergeable ("PR status unknown"); `gh` absent leaves M1–M3 standing, and the report warns
  that open-PR protection was off. One failure costs only its own branch, up to the limit in R47; a group of branches that fails is asked again one by
  one (R62).
- R18 — a worktree mid-rebase or mid-bisect is never asked about and never acted on, like a locked one; its branch is `protected`.
- R19 — every question has 2–4 options; multiSelect chunks are balanced (never a 1-option chunk), and a single candidate gets a sentinel option (`Keep all`,
  or `Push none` for pushes) that names no branch.
- R20 — `apply` runs `git worktree prune` before any branch deletion.
- R21 — `push-trunk` with no `refs/remotes/origin/<trunk>` does not push: `ok: true`, `reason: 'rejected'`, with a `detail` naming the missing ref.
- R22 — `verify.json`'s `sha` is HEAD at verify time, and `push-trunk` compares it with `refs/heads/<trunk>`; a mismatch fails closed as
  `stale-verify`.
- R23 — `apply` skips `delete-remote` and `push-branch` aimed at the trunk as `protected`, as it already did `delete-local`.
- R24 — `apply` results carry an optional `detail` (git's stderr) and a null `reason` when `done`, and gain the reasons `in-progress` and
  `git-failed`. `apply` stops with `no-plan`, `bad-plan` or `linked-worktree`, and takes `--plan <file>` to run a plan other than `plan.json`.
  `lease-failed` also covers a remote branch that is already gone, so it is worded neutrally.
- R25 — a `done` stash-branch result names the new branch in `reason` and, when it was pushed, carries `push: 'done' | 'downgraded' | 'rejected'`,
  or `'network-timeout'` when the push was left out (R55).
  A parent-path ref blocking the name skips it as `name-conflict`, a `stash -a` holding ignored files as `stash-conflict`, and a filesystem failure
  around the temporary worktree as `io-failed`; the stash is kept in each case. So it is when the scan refuses the stash's content: `skipped` /
  `secret-or-junk` (R45).
  A branch commit that fails for any reason but "nothing to commit" (no identity, a signing hook) is `failed` / `git-failed`, detail `stash kept: …`.
- R26 — a stash is dropped after `stash-branch` only when the new branch commit provably holds it exactly; otherwise the new branch is deleted, the stash
  kept, and the action skipped as `stash-conflict`.
- R28 — an unparseable state file is the stop `bad-state`; `report` alone treats it as missing and adds a warning instead.
- R29 — recovery lines POSIX single-quote any branch name holding characters outside `[A-Za-z0-9._/@+-]`, so they paste into a shell safely.
- R30 — `report`'s Deleted section reads the deleted tips from `apply.json`'s results, never by pairing against `deleted.log`.
- R31 — `preflight`'s payload carries `stateDir`, the state dir under the git common dir. SKILL.md reads it from there and never derives the path,
  which would be wrong for any `.git`-file layout and could land a message file inside the working tree.
- R32 — a `linked-worktree` refusal, from `preflight` or `apply`, writes nothing to the state dir, not even its own envelope: that dir is shared with
  the main tree, whose in-flight run it would otherwise overwrite.
- R33 — exit code 1 with `Usage:` on stderr is the caller's malformed invocation, to be fixed once; any other exit 1 is an engine failure (an
  unexpected git error rethrown by `main()`), and the skill stops, runs `report` and relays stderr.
- R34 — after `not-a-repo` or `linked-worktree` the skill relays the stop envelope directly and never runs `report`: the first leaves no state dir,
  and the second (R32) leaves this run nothing in it, so `report` would show nothing or the main tree's own run.
- R35 — replaced by R44: `stage-scan` ran `add -A` on the real index and renamed a copy back on a stop, which a kill never reached.
- R36 — `apply` writes `apply.json` on every exit once the plan is loaded. A failed `worktree prune` becomes a warning in the payload's new
  `warnings` list, which the report shows; an error inside one action that is not git's own is that action's `failed` result with reason `internal`;
  a `deleted.log` write that fails after a deletion keeps the `done` result and adds a warning; and an error outside every action writes the results
  so far as a `partial: true` apply.json before it is rethrown as an engine failure (R33). R55 saves that file after every action. `<stateDir>/deleted.log`
  stays the durable record.
- R37 — with no AskUserQuestion the survey's `unattended` answers are applied, not skipped (2026-10-02, the user's call: cleaning up merged work is the
  point of the skill and needs no answer). They are built from `offered`, so `buildPlan` accepts them by construction, and they hold merged work only;
  a dirty worktree on a merged branch is removed and its changed or ignored files are lost. Narrowed by R50: not when that branch is unstarted; and by R61:
  not while its merge is not on `origin/<trunk>`.
- R38 — superseded (§5, 2026-11-04): a content-level bucket for branches whose every changed path is already identical on `origin/<trunk>`. A
  backlog-manager run on a squash-merge-only repo kept 7 such branches as `active` (all under the stale threshold) and offered two for a push; each had
  landed squashed, inside a bigger PR, or past its merged PR's head. Superseded branches get their own multiSelect, nothing deletes them unticked,
  `unattended` never answers it, a superseded record is never `unpushed`, and its deletions carry basis `superseded`, re-proven in `apply`.
- R39 — relaxed M4 (2026-11-04): a merged PR into the trunk proves the tip when its head is the tip, or an ancestor of it with no merge commit in
  between and every later commit either patch-equivalent on `origin/<trunk>` (`git cherry`) or leaving every path it touches identical there; the net
  head→tip change then passes R11's containment gate. `prLookup` reports that case as `merged-below-tip`, and the reason names the later commits.
- R40 — opt-in auto answers (2026-11-10, the user's call): `survey --auto-merged --auto-clean` answers the merged question, the clean worktrees of
  superseded/abandoned/gone-unproven branches, and superseded branches whose worktrees are all clean, so none of them is asked. The answers ride in
  `survey.auto` (not the model's answers) and `plan` folds them in (`foldAuto`: lists unite, maps fill the unanswered, the user's scalar wins), so the model
  never maps them. Unlike `unattended` they never lose uncommitted work, never touch a detached or active/protected tree, and never delete an
  abandoned or gone-unproven branch, since nothing proves its content is elsewhere. Dirty trees stay a question. `apply` re-proves as for any answer.
- R41 — no model-written file in the state dir (2026-11-14, #465): Claude Code guards `.git/`, so an unattended session's write of `answers.json` or
  `commit-msg.txt` there was refused and the run ended without a report (6 of 100 runs, 2026-11-02 → 11-13). `plan --answers -` reads the answers JSON
  from stdin, `plan --unattended` plans `survey.unattended` from the run's own survey.json, and phase 1 commits with `git commit -F -`, the message on
  stdin. `--unattended` belongs to `plan` alone and never goes with `--answers`; `--answers <file>` still works for a caller outside `.git/`.
- R42 — per-tip proof (2026-11-28, #598): a survey record's `local` and `remote` each carry their own `proof` — M1–M3 when those prove that tip, `M4`
  when it is the one tip only the merged PR proves, `null` on both tips of an unmerged record — while the record's own `proof` and `reason` stay the local
  tip's. `plan` gives each `delete-remote`, `delete-local` and merged `remove-worktree` the proof of the tip it acts on, falling back to the record's
  `proof` for a survey.json written before this. Before it, a branch whose local tip was M1–M3-proven but whose remote tip rested on M4 planned both
  deletions as the local tip's proof, so `apply` never ran the remote tip's PR re-check and skipped that deletion as `not-merged-on-origin` every time.
  `apply` is unchanged: it still re-proves every tip live (R16).
- R43 — M5, a merged PR that grew past the tip (2026-12-02): a merged PR into the trunk, found by head ref name like M4, proves a tip that is an
  ancestor of the PR's final head. backlog-manager kept five merged branches as `gone-unproven` (execute/464 #467, execute/469 #490, execute/503 #537,
  execute/541 #544, jira-detail-tabs #579): each PR got more commits after the local branch last moved and merged by squash, so M1–M3 find none of the
  tip's commits on the trunk, and M4 only accepts a head at or below the tip. The tip's own content may not be on the trunk byte for byte (a later
  PR commit may rework it), which is why this is a PR proof and not a content proof: the PR that held the tip merged into the trunk, and GitHub keeps
  `refs/pull/<n>/head`, so every deleted commit stays fetchable and the recovery line still names it. When this repo lacks the head, `git fetch
  --no-tags --no-write-fetch-head origin refs/pull/<n>/head` brings its objects in and writes no ref and no FETCH_HEAD, so survey still changes no
  ref; a failed fetch proves nothing. The PR number reaches the refspec only as a positive integer and the head only as a full sha. `prLookup` now
  asks `gh` once per branch (since R62 once per 50 branches) and judges each tip M1–M3 left unproven on its own (`prVerdict`): `merged-at-tip` and
  `merged-below-tip` are M4,
  the new `merged-above-tip` is M5, and the record is merged only when every unproven tip is proven. Before this, M4 stood in for one unproven tip
  only, so a local tip below the PR head with the remote tip at that head was never merged. `apply` re-proves an action labelled M4 or M5 with the
  same lookup and accepts either answer. M5 branches join the merged set like any other, so `--auto-merged` and `unattended` delete them, and the
  merged set still leaves out a branch with a dirty worktree: `--auto-merged` asks about that worktree, while `unattended` removes it as R37 says.
- R44 — `stage-scan` never writes the real index until the scan is clean (2026-12-24, #858, replaces R35). It copies the index file itself
  (`rev-parse --git-path index`, which honours `GIT_INDEX_FILE`) to `<index>.git-sync-scan`, points `GIT_INDEX_FILE` at the copy for `add -A` and every
  scan call, and renames it over the index at the end; a hit or an error deletes it. Before this a run killed by a timeout left everything staged, secrets
  included, and the next run took that state for the user's own. It is a file copy and never `write-tree`/`read-tree`, so skip-worktree, assume-unchanged
  and intent-to-add entries survive a stop. A leftover copy, and git's lock on it, are deleted at the start of the next run. The rename holds
  `<index>.lock` and refuses with `scan-failed` when another process has it, as `add -A` on the real index did, or when the index is no longer
  byte-identical to the one copied: a merge or a branch switch that finished during the scan moved HEAD too, and the copy would stage its reversal. An index an older version left fully staged cannot be told apart from the user's own staging
  and is left alone. Names and sizes are read in one git call each and contents in batches, never one launch per path.
  The copy keeps the index's time, rounded down to the second (2026-12-31): with a newer one git trusted the recorded size and time of a file edited in the
  second of the last index write, so its old content was staged, or the tree called clean, and the edit stayed hidden from `git status` afterwards.
- R45 — the scan covers every commit the engine makes and every file in it (2026-12-24, #850). `stash-branch` committed what it had staged itself, with
  the user's hooks off and no scan, so a `.env` that stopped `stage-scan` and was then stashed reached origin through "Branch + push". `scanStaged` now
  runs in the temporary worktree before that commit; a hit is `skipped` / `secret-or-junk`, with up to five `<path> (<reason>)` in `detail` and never the
  matched text. "Branch, local" is scanned too, since the next run would offer that branch for pushing and a branch push has no scan. The content read
  passes `--text`, so a file git calls binary is read like any other; the staged stat still says `Bin`.
- R46 — a child with a time limit runs under a supervisor (2026-12-24, #857). The limit of a check, an install or a network git call was a timer in the
  engine, and the child had its own process group, so a signal to the engine's group ended the timer and not the child: a hung test suite kept running
  with no limit. `bounded-run.mjs` sits in the child's group and kills it once the engine is gone. A signal handler in the engine was not an option: it
  waits in `spawnSync`, where no handler runs, and SIGKILL has none. `gh` calls are not detached, so a stop of the engine's group reaches them.
- R47 — a stalled `gh` stops costing time (2026-12-24, #857, narrows R17). After 3 calls in a row about the pull requests of one repo have timed out, whether
  for a group (R62) or for one branch, no more start in that run and every later branch reads `unavailable`, which keeps it from being offered for deletion
  (R48). A success or a quick failure sets the count back to 0. A PR head whose fetch failed is not fetched again in the run, and after a fetch that timed out
  no other PR head is fetched.
- R48 — no PR answer, no offer (2026-12-24, #857, widens R17). A failed lookup kept a branch out of the merged set but not out of the abandoned and
  gone-unproven question, whose picks `apply` runs with no PR lookup, so a stale branch with an open PR could be deleted. On a GitHub remote a branch
  that would be superseded, gone-unproven or abandoned is now `protected` when its lookup gave no answer: a timeout, the R47 limit, a failed call, bad
  output, or no `gh`. The reason ends in `PR status unknown (gh failed)` or `(gh absent)`. M1–M3 still delete with `gh` absent (R17): they need no PR.
  The cost, accepted: without `gh`, a GitHub repo's old unmerged branches have to be deleted by hand.
- R49 — nobody there is not a skip (2026-12-26, the user's call, widens R37). Since #965 a dashboard session has AskUserQuestion, so a Sync click nobody
  watched got a refusal instead of the preset and cleaned up nothing. A question the dashboard reports as unanswered, or a call that fails with
  `Stream closed` because nothing could show it, now takes `plan --unattended`, unless an earlier call of the round was answered or skipped. A skip is
  the user's own choice and keeps everything. The two are told apart by the opening words of the result, which come from the dashboard's
  `server/lib/pending.ts`; `test/guards/unanswered-prose.test.ts` there holds both sides together. Any other failure keeps everything.
- R50 — an unstarted branch is not merged work (2026-12-27, #930, narrows R37 and with it R49, which runs the same preset). A worktree another session had
  just made has its branch at a trunk commit, which M1 proves like any fast-forward merge, so an unattended run removed it with the uncommitted work in it.
  A branch cut from a feature branch that then lands is the same case under M2 or M3, since a proof judges the tip and not the branch. A merged record is
  now `unstarted` unless the branch's own reflog shows for certain that the branch's own work is in what landed, and every doubt keeps the worktree:
  - The reflog reaches back to the branch's creation and holds only own commits (`commit`, `cherry-pick`, `revert`, `am`), merges, pulls, rebases and
    renames. A missing or expired reflog, a reset, a reflog copied by `git branch -c`, or any other entry is a doubt.
  - Every path the own commits touched reads in the tip as the last of them left it, and reads differently at the branch's starting point, at each commit a
    rebase replayed onto and at the merge-base with the trunk. So a commit that a rebase dropped, that was taken back out, or that had landed before the
    branch moved on is a doubt. So is a path that somebody else's change touched as well, which costs a question and no work.
  - A tip on the trunk (in the proof ref, or in the local trunk's reflog, since `sync` rebases an unpushed trunk commit) is itself an own commit.
  A branch checked out from its own `origin/<name>` with no commit made here is a doubt too: its reflog is the same whether the other machine committed to
  it or only pushed it. An unstarted branch that a worktree holds leaves the merged set, clean or dirty, so its worktree is always a question and no
  standing answer (`unattended`, `--auto-merged`, `--auto-clean`) removes it. One with no worktree is still deleted with the merged set, and a picked Remove
  still takes the branch along: its tip is proven merged. R37 holds for branches whose own commits landed.
  Because the mark is a doubt, the texts state it as one (2026-12-29, #1002): the reason is `merged, but may have no commits of its own yet (<proof>)`, and
  Remove says `branch <b>, which is merged but may have no commits of its own yet, is deleted with it`. They used to say `no commits yet` of a branch whose
  commits the other machine had made and merged.
- R51 — `main()` is the one home for an engine failure (2026-12-27, #931, completes R33). It turned only a `Stop` into an envelope, so each phase had to
  convert its own git errors: push-trunk did (R21), then `apply` (R36), then `stage-scan` (R35, R44), and `sync` never did, so a trunk held by another
  worktree left a stack trace and a report that said nothing. An error that is not a `Stop` now writes `<cmd>.json` as `{ok: false, cmd, stop:
  'engine-failure', detail: {message}}`, `message` being the error's first line, and is rethrown unchanged: exit 1, an empty stdout and the stack on
  stderr stay as in R33. Two limits: the `partial` apply.json that R36 writes is kept, and a state write that fails as well never replaces the original
  error. So R21, R36 and R44 are no pattern to copy: a phase names a stop only for a failure the user's ordinary repo can cause and the user can clear.
  By that rule `preflight` stops with `trunk-held` before anything is committed or cleared, and `sync` with `checkout-failed`, `rebase-refused` and
  `abort-failed`. `rebase-refused` is a rebase that never started (no `rebase-merge` or `rebase-apply` in the git dir): an edit hidden by `--skip-worktree`
  is in the way, or `origin/<trunk>` is missing. There is nothing to abort then, so it carries the rebase's own stderr. The two checkouts pass
  `--no-overwrite-ignore`, since git's default replaces an ignored file the trunk tracks, which no commit and no `git status` shows. `git rebase` has no such
  option, so an ignored file that only the fetched commits track is still replaced.
- R52 — `stage-scan` keeps its objects in quarantine until the scan is clean (2026-12-27, #932, widens R44 to the object store). `git add` stores every blob
  before a rule has judged it, and deleting the index copy only made those objects unreachable. Git drops unreachable objects after about two weeks, and only
  when a `gc` runs, so a routine that kept refusing the same growing log added one full copy per run. `GIT_OBJECT_DIRECTORY` now points the scan at
  `<objects>/tmp_objdir-git-sync`, as git's own `receive-pack` does for a push. Its `info/alternates` names the real store; the environment variable for that
  splits on `:`. The fixed name lets the next run delete a killed run's leftover, and `git prune` knows the prefix. A clean scan moves the objects first and
  replaces the index second: loose ones, then packs, a pack's `.idx` last. It moves exactly what `git add` had written, so an object that went away during
  the scan is `scan-failed` and never an index that names a missing blob. Checking path and size before the add was no fix: the size rule judges the blob,
  which for a Git LFS file is a small pointer (R64 does check before the add, but only what no attribute converts). Two limits: a clean scan that then fails on
  `index.lock` or on a changed index has already moved its objects,
  and `stash-branch` still adds straight into the store, where the stash's own content already is.
- R53 — an install that is owed outlives the run (2026-12-27, #937, completes §9). "Is `node_modules` up to date" was read from "did the lockfile change
  during this run", which holds only when the run that pulled the change also installed it. After an install that failed, timed out or was never reached,
  the next run started at the new commit, saw no change, and ran the checks on the old dependencies: a false red, or a false green that pushed the trunk.
  `<stateDir>/install-pending` now says that an install is owed, and the preflight reset keeps it. `sync` writes it when the lockfile changed, `verify`
  writes it before any install starts, and only an install that exits 0 in time removes it, so a partial `node_modules` is not taken for an installed one.
  Its presence is the whole message; the sha and the reason in it are for a person. A write or removal that fails is a warning of `verify`. Two costs,
  accepted: a repo whose checks are not Node's can keep the file for good, where nothing reads it, and a user who installed by hand in between gets one
  redundant install. One limit: only a `sync` that finishes writes it. One that stops after the checkout (a conflict) does not, and a
  lockfile the user's own pull or rebase brings in between is not seen either.
- R54 — `sync` records which commits the run made (2026-12-27, #936). The report used to log `<startHead>..<startBranch>` at the end of the run. On a start
  on the trunk, `sync` has rebased the trunk under that range by then: every pulled commit was listed as committed by the run, and so was an older unpushed
  commit, whose sha is new. After a carry the opposite: the trunk is back at `origin/<trunk>` and the run's own commit was gone. `sync` now reads the range
  after its fetch and before its checkout, without what `origin/<trunk>` has, and after the rebase finds each commit again by author name, email, date and
  subject, which a rebase keeps. Its payload's `committed` is a list of `{sha, subject, onOrigin}`, newest first; `onOrigin: true` is a commit the rebase
  dropped and whose change the files of `origin/<trunk>` hold (`netDiffContained`, R11a), with its old sha. The drop alone does not prove that: git compares
  patch ids with origin's history, where a later commit may have reverted the change. A dropped commit without that proof is `onOrigin: false, dropped: true`,
  and the report says its change was not found on origin. A merge commit the rebase flattened is left out; it held nothing of its own (R76). When `sync`
  stopped or never ran, the report logs the range as before, which is right then because the trunk has not moved. Limits: of two commits with the
  same four values where the rebase dropped one, the list can mark the wrong one; a dropped commit whose lines, or the lines around them, were edited again
  on origin is reported as not found, since the proof is exact; and a second `sync` in one run, which the procedure never does, also lists
  a commit that was unpushed before the run, since the first one gave it a new sha.
- R55 — one git timeout ends the network part of `apply` (2026-12-27, #942, does for git what R47 does for `gh`). Each push may take the full 5 minutes, so a
  plan of 12 remote deletions on a stalled network could take an hour, and a run killed in the middle had saved nothing. After a push, a remote deletion or a
  PR-head fetch that timed out, every later `push-branch`, `delete-remote` and `carry-trunk` is `skipped` / `network-timeout` without a call, and no PR
  head is fetched any more, so a deletion that needs one to be proven is skipped as unproven. Local actions still run: a stash is still branched, and only its
  push is left out. That stash is kept, unlike one whose push was tried and failed, because nothing has tried to bring its content to `origin`; the cost is
  that the next run asks about it again. A quick failure, a refused push say, stops nothing. `apply.json` is saved after every action with `partial: true`
  and the `apply stopped early` warning, and once more without them at the end, so a kill loses only the action in flight. State files are renamed into
  place, so none is ever half-written. In a partial clone a local call that times out counts too (R65).
- R56 — `verify` saves as it goes (2026-12-27, #942). It may take 10 minutes per check with no limit on the whole, so the tool call that runs it can end
  first, and a killed verify left no `verify.json`: the report could not say which checks had passed. It is now written after the install and after each
  check, with `partial: true` and the status `unfinished` until the last one is done. `push-trunk` refuses a partial one as `verify-unfinished`, after the
  `stale-verify` test and whatever its status says. A limit for the whole phase was not the fix: it would turn a slow repo red.
- R57 — a refusal is bounded (2026-12-27, #942). `secret-or-junk-staged` held one hit per file, so a `node_modules/` nobody had ignored was tens of thousands
  of entries in the one envelope the model has to read. `detail.hits` now holds one entry per junk directory, `{path: 'node_modules/', reason, files}`, and
  at most 50 entries; `detail.more` counts the entries left out. Secrets come first, so junk never hides one. `scanStaged` itself still returns every hit:
  `stash-branch` shortens its own list. The staged list and stat of a clean scan keep their length, because the commit message is written from them.
- R58 — a ref name is read in full and cut by us (2026-12-27, #946). Git's short names (`symbolic-ref --short`, `%(upstream:short)`) depend on the repo's tags:
  beside a tag `v2`, the branch `v2` reads `heads/v2`. Preflight then recorded a start branch that no ref lookup found, and the survey gave a branch an upstream
  that did not match `origin/<name>`. `shortRef` and `headBranch` ask git for `refs/heads/v2` and cut the prefix, and the report's fallback log names
  `refs/heads/<startBranch>`, since a bare `v2` in a range is the tag. `sync` names `refs/remotes/origin/<trunk>` for the same reason, both where it counts the
  pulled commits and where it creates a missing local trunk. The one `--abbrev-ref` left, in `sync`, is read only for its exit code.
- R59 — uncommitted files hold the trunk, not the run (2026-12-28). `sync` stopped with `dirty-tree`, and phase 1 ended the run on a refused commit or a scan
  hit. In a repo where a hook refuses commits on the trunk, two leftover files then blocked the nightly cleanup four nights in a row (2026-12-24 to 27) and
  31 stale worktrees were left. Nothing after `sync` needs a clean main tree: the survey and `apply` judge against `origin/<trunk>`, and
  `apply` never touches the main tree but for `carry-trunk`. So on a dirty tree `sync` fetches, checks out and rebases nothing, and returns
  `held: {count, files}` with at most five paths. A fetch that fails still stops. `survey` then offers no carry, since `reset --keep` would meet the files, and
  `push-trunk` answers `dirty-tree`, since checks that ran beside uncommitted files say nothing about the commits alone; the skill skips both
  phases 5 and 6. The report says `not synced` with the paths, and `Not committed: secret-or-junk-staged` in place of `Stopped at` once `sync` has run.
  `scan-failed` still stops the run: something else may be writing to the index.
- R60 — a routine learns that a run was not complete (2026-12-28). The wrapper calls a claude step ok when the CLI says `is_error: false`, which is also what a
  session says that ended with "stopped, nothing was done", so every blocked night read ok. The wrapper names a file in `ROUTINE_INCOMPLETE_FILE`
  (`docs/subsystems/routine-runs.md`), and `markIncomplete` writes why the run is not complete: `git-sync did not finish` from preflight on, the stop's name at
  a stop, and in `report` the verdict, which is empty only when no phase stopped, `sync` was not held and `apply` finished. A held run is therefore a failed
  step although its cleanup ran, because the files wait for a person. Red checks and a refused push are not: the run did all it could and the report names them.
  `runCheck` drops the variable, or a repo whose tests run git-sync would overwrite the verdict.
- R61 — a worktree on a merged branch goes only when its HEAD is proven on `origin/<trunk>` (2026-12-29, #1001, narrows R37). Where the trunk may be pushed, the
  survey proves a merge against the local trunk, because phase 6 normally publishes it before `apply`. With red checks or a refused push it does not, and an
  unattended run then removed a dirty worktree with its uncommitted files while the branch beside it was kept as `not-merged-on-origin`. `buildPlan` wrote the
  action in two places, and only the one for clean worktrees carried the `merged` basis that `apply` re-proves. `worktreeRemoval` now writes both, and
  `test/guards/git-sync-worktree-removal.test.ts` fails on a second site. A Remove the user picked is re-proven too: its question offers a merged branch deleted
  with its worktree, and keeping both costs one more question on the next run, while lost files cannot be brought back. A worktree on any other branch, or a
  detached one, carries no basis: nothing claims that its work landed, and the pick is the user's.
- R62 — pull requests are asked for in groups (2026-12-29, #1003). The survey made one `gh pr list --head` call per branch, about a second each, so 120 branches
  took two minutes. `prLists` now asks for 50 branches per `gh api graphql` call, one aliased field per branch, each with its own 20 newest PRs. One big
  `gh pr list --state all` was not the fix: past its limit an open PR would go unseen and its branch would lose its protection. An answer counts only when it is
  whole. A group that fails is asked per branch, so one bad name still costs only itself (R17). The answers belong to the one `survey` call: `apply` asks live,
  once per deletion that rests on a PR (R16).
- R63 — blobs are read in batches, and a proof is made once (2026-12-29, #1003). The containment gate read three blobs per file with one git process each, and
  `apply` proves a worktree, a remote branch and a local branch on the same commits. `blobContents` now reads one batch per `CONTENT_BATCH`, cut by the size in
  each header, as `latin1`, so no byte is lost. `keptProof` keeps a result in the process under the full shas it was made from. That does not weaken R16: a
  proof depends on the commits alone, the tip and the PR are still read each time, and a moved `origin/<trunk>` is a new sha. An error is never kept.
- R64 — `stage-scan` judges before the add what the add cannot change (2026-12-29, #1003, narrows R52). `git add` compressed a forgotten `node_modules/` or a
  database dump in full, only for the scan to refuse it. Two kinds of path are now left out of the add and get their hits by name and size: a junk directory
  with nothing tracked in it, and a file whose size on disk is over twice the limit and over twice its committed size, with no `filter`,
  `working-tree-encoding` or `ident` attribute. Twice, because turning CRLF into LF can halve a file. Everything left out has a hit, so a clean scan has always
  added everything. In doubt the old way is taken: a name that is not UTF-8, a nested repository, a tracked file in the junk directory. The refusal is the one
  of a full add, with one difference: a refused file that git could not have added, unreadable or outside a sparse checkout, was `scan-failed` and is now named.
- R65 — in a partial clone every git call has the network limit (2026-12-29, #1003, widens R55 to local calls). Such a clone downloads a missing blob in the
  middle of any command that reads it, so a stalled network hung a checkout or a proof with no limit. A call there now gets the limit of a fetch, and its group
  is asked to end before it is killed, because git removes its lock files on SIGTERM. After one timeout no local call may use a transport
  (`GIT_ALLOW_PROTOCOL` is empty), so a missing blob fails at once and its branch is unproven, which keeps it. The supervisor costs two node processes per call,
  so a command that only reads is first tried with no transport allowed, where it cannot hang, and runs again under the limit only when it lacked a
  blob. `sync` downloads what the checkout and the rebase will read before it starts either, since a checkout deletes files before it fetches the new ones; a
  download that fails is `fetch-failed`. Accepted cost: that download also covers changed files outside a sparse checkout. A full clone is asked once per
  directory whether it is partial, and is otherwise untouched.
- R66 — a branch whose GitHub issue is done goes without a question, with `--source github` (2026-12-29, the user's call). On that day 26 of the 66 branches in
  the five repos of the nightly run had an issue closed as completed and no merge proof, usually because the PR came from a rebased or second copy. It is a
  fact of its own and not a sixth proof: a merge proof would let an unattended run remove dirty worktrees (R37), and the report would call work merged that is
  on no trunk. The day after the closing leaves a session that is still finishing up its worktree. The committer date is judged, because an amend and a
  rebase keep the author date; it also stops a number that matches an issue by accident. Ignored files count as dirty, since a `.env` is in
  no commit and no recovery line brings it back. `apply` asks GitHub before the live checks of each action and judges the answer after them, because the
  call can take many seconds in which somebody may commit or save a file. The answers are kept for the branch's other actions, by branch and issue number. A
  failed group is not asked per issue, unlike R62: no answer keeps the branch. Accepted cost: the commits of such a branch are usually on no other branch, so
  the recovery line works only until git drops them.
- R67 — `git()` turns `log.showSignature` off for every call (2026-12-29, #1002). With it on, git prints the verifier's lines on stdout before each signed
  commit. Five calls turned it off themselves and two did not, so one signed commit was carried as four, under a generic title, and the report listed `gpg:`
  lines as commits. `test/guards/git-sync-git-calls.test.ts` fails on a second place that starts git and on a second mention of the setting.
- R68 — a dangling `origin/HEAD` is repaired by asking origin (2026-12-29, #1002). After a rename of the default branch, `fetch --prune` deletes `origin/<old>`
  and leaves `origin/HEAD` naming it, and nothing ever set it anew, so every run stopped with `no-upstream`. `sync` now runs `git remote set-head origin --auto`
  right after the fetch, before a held tree returns, so the later phases and runs read the repaired ref. Falling back to `main` in `trunkOf` was rejected: where
  the trunk is `develop`, a `main` can be a release branch. An `origin/HEAD` that is unset, or whose branch exists, is not touched, but the trunk is read again
  after every fetch: from git 2.48 on, the fetch itself creates an `origin/HEAD` that is unset. When the command fails, the run stops on the old name as before.
  The old local trunk stays as an ordinary branch whose upstream is gone, with any commit phase 1 made on it.
- R69 — a push uploads its Git LFS objects first, and hooks stay off (2026-12-29, #1002). Git LFS uploads from the `pre-push` hook, which `core.hooksPath` turns
  off, so only the pointers went out, and GitHub refuses a push whose objects it does not have. `pushHead` is the one function that pushes a branch, the trunk
  included. It looks for `filter=lfs` in the `.gitattributes` files of the pushed tip, in what the commits origin does not have yet, those of a merged side
  branch included, changed in such a file, and in `.git/info/attributes`; when it is there, or the look fails, it runs `git lfs pre-push origin` with the line
  git would write to the hook. A failed upload stops that push and is reported as the push's own failure, and one that times out counts as a stalled network
  (R55). Without git-lfs installed, which only git's own line about `lfs` proves, the push goes out as before. A deletion uploads nothing. No other `pre-push`
  hook is replaced. One limit: a filter set only in the user's own `core.attributesFile` is not seen.
- R70 — `survey --no-questions`, and labels that say what they mean (2026-12-30, the user's call). A run with all three flags still asked nine questions, three
  of them about pushing old local branches, so it could not run in the background. The flag asks nothing and approves nothing: whatever the other flags do not
  take is kept and listed. It is not the `unattended` preset (R37), which removes a dirty worktree on a merged branch; `unattended` is empty in this mode, so a
  session that plans it by mistake cannot do that. The report also printed `(active): recent` for a branch nobody had touched in 28 days. `active`, `abandoned`
  and `gone-unproven` now read `unmerged` there, with `last commit 28 days ago` as the reason; the bucket ids in the state files are unchanged.
- R71 — a merged PR of the branch's own name shows that the branch was started (2026-12-30, the user's call, as R72–R75; narrows R50). A rebase that brought in
  other changes to the same file, a reflog without its first entry and work taken back out each made `ownWork` say no, although GitHub had merged that very
  branch. The PR settles it, for a tip that is not on the trunk: one that is can be a branch made anew under an old name.
- R72 — disposable ignored files. R14 keeps a worktree for any ignored file, which kept every worktree that a tool had copied its settings file into. A file the
  main tree has byte for byte is no loss. For scratch folders the user lists the paths in `git-sync.disposable`; none is built in, since the engine cannot tell
  one repo's scratch from another's only copy. Only ignored files are ever left out, so a listed path never hides work that could be committed.
- R73 — superseded looks at the trunk's history (widens R38). The trunk usually edits the same files again, and from then on R38 never held. `landedAt` walks
  the first-parent line from the merge-base once and stops at the first commit where all the changed paths read as in the tip. The landing must be whole: files
  that landed one by one with others already changed in between do not count. A later commit that names the landing in `This reverts commit` or by the
  `Revert "<subject>` title GitHub writes cancels it. It stays a content match and no merge proof, so its buckets, questions and `--auto-clean` rule are R38's.
- R74 — M6, a merged PR of another branch. A branch merged into a run branch, or renamed before its PR, has no PR under its own name. The survey asks GitHub for
  the PRs linked to each tip still unproven, 50 per call. GitHub links more than the commits a PR holds, so git must confirm that the PR's head holds the tip.
  A commit GitHub does not have is linked to none. Following a stacked PR whose base is another branch was left out: only a PR based on the trunk counts.
- R75 — worktrees nobody uses (narrows R50). An unused worktree was kept forever, since a fresh one looks the same. Its age tells them apart: the newest of
  `gitdir`, `HEAD`, `logs/HEAD`, `ORIG_HEAD` and `COMMIT_EDITMSG` in its git dir, not the index, which any `git status` rewrites. After 24 hours it goes when it
  is clean and every commit in its reflogs is on the trunk or below the tip. The same wait now holds for every standing answer, so a session that has just
  merged its PR is not cut off. A process with its working directory inside, read from `/proc` or `lsof`, holds the worktree against any answer, the user's own
  too. A process that only has files open there is not seen.
- R76 — a merge commit on the trunk keeps what it holds (2026-12-30, #1000). A plain rebase leaves merge commits out and replays only the ordinary ones, so a
  fix made in the merge itself was gone from the trunk while `sync` said `ok: true`, and work that a merge had thrown away (`-s ours`) came back. It happened
  even with nothing new on origin, since git rewrites a history that is not linear. So a trunk that already holds `origin/<trunk>` is not rebased, and its
  merge commits stay, which `push-trunk` may then publish. After any other rebase of a trunk with a merge commit, `netDiffContained` is asked both ways: the
  trunk's own change is in the result, and what the result adds to origin was in the trunk. If not, or if git cannot tell, `reset --keep` puts the trunk back
  and the stop is `merge-not-kept`. `--rebase-merges` is no fix: it makes each merge again without the changes made by hand in it. `sync` does not merge
  `origin/<trunk>` by itself either, since phase 2 is a rebase and never settles such a case alone. Accepted cost: the proof is exact, so a run can stop
  although nothing was lost, when origin edited the lines around a local change.
- R77 — a dirty worktree of a done issue is saved, then removed (2026-12-30; narrows R66). Such worktrees stayed forever, although their issue was closed and
  their last edits were older than that, so the files go into a commit under `refs/git-sync/saved/` and the worktree goes; a merged branch takes this way too,
  because no standing flag saves its dirty worktree. A done branch whose worktrees are all clean goes without the 24-hour wait, as before.
- R78 — a done branch that is only on `origin` is deleted (2026-12-30; narrows R66). It was presumed to be the other machine's work, but after the issue
  closed and with no commit since, it is what a finished run left behind. No rule covers a local branch of another name that tracks it, or a PR based on it:
  neither is looked for. Accepted cost: no ref holds its commits afterwards, so the recovery line works only until git drops them.
- R79 — M7, a PR into a branch that later reached the trunk (2026-12-30; narrows R74 and R15). Work stacked on a run branch stayed unmerged although that
  branch's own PR had brought it to the trunk, so it counts when git finds the first PR's merge commit under the second PR's head. One level only, and as for
  M6 a revert made on the base before it merged is not seen.
- R80 — a held worktree names its processes (2026-12-30). "In use" gave the user nothing to act on, so the reason says which program, since when and on which
  port, and git-sync still stops none.
- R81 — folders that are no worktree are listed (2026-12-30). A removed or half-made worktree can leave its folder behind where no rule looks, so the report
  names them and removes nothing, since git cannot say what is in them.
- R82 — each look into a worktree has its own index copy and quarantine (2026-12-31; narrows R77). With one fixed name, a second run deleted the first one's
  copy, git took the missing index for an empty one, and the save held no files while the worktree went. The name now holds the pid and a random part. A
  directory whose process is gone is removed by the next look, and one that cannot be removed stops nothing. A look also refuses when the copy's entry count
  is not the same before and after a `write-tree`: that the file exists afterwards proves nothing, because git writes a missing index anew.
- R83 — a branch that an open PR uses as its base stays on `origin` (2026-12-31; narrows R17 and R48). GitHub closes that PR when the branch goes, and no merge
  proof or issue state says anything about it. Such a branch is `protected`, both copies; an `active` one stays `active`, so that it can still be pushed. The
  same holds when the list cannot be read, `gh` absent included: without `gh`, merged branches still go when they are only local, and no branch with a copy on
  `origin` is deleted. The lookup is its own, against the slug of `origin`, because that is where the branch is deleted, and the branch's own lookups follow
  `gh`'s pick. `survey` asks in groups of 50, and per branch for a group with no answer, as in R62; `apply` asks once per deletion, right before the push.
- R84 — an unresolved conflict stops the run (2027-01-02, #1083). A `stash pop`, `merge --squash` or `checkout -m` that conflicts leaves none of the files
  that `in-progress-operation` looks for, and `git add -A` then staged the files with their markers, for a commit whose message is written without reading the
  diff. `preflight` and `stage-scan` both ask the index for entries with a stage above 0: the first so that a refused run keeps the earlier state files, the
  second because it would destroy the evidence and can be called alone. It ends the run, unlike a secret (R59), as the same tree in a plain merge conflict
  does. There is no rule on marker lines: it would refuse tests and documents that quote them, and a modify/delete conflict has none. Accepted limit: after a
  `git add`, `git reset` or `git restore --staged` on such a file the index no longer says "unmerged", so markers left in it pass.
- R85 — only a closing by somebody with write access counts (2027-01-02, #1085; narrows R66). GitHub lets the author of an issue close it as completed with no
  access to the repo, so an outsider could have a maintainer's unmerged branch deleted by filing and closing an issue with its number. The lookup reads the
  actor of the last closing event and asks GitHub once per login and run for that person's permission: `admin` or `write`. Anybody who can write could
  delete the branch on `origin` already. A bot, an app or a deleted account does not count, since an outsider can trigger some workflows. Where the permission
  cannot be read there is no answer, and the branch stays. Accepted cost: GitHub refuses the question to a user without push access, so in such a repo no
  branch is done any more, its local copies included.
- Phase B (2026-10-15): PR-only trunks — `main` of the dashboard repo accepts changes only through a pull request, so git-sync reads the trunk's rules
  (§6), never pushes a PR-only trunk, and offers to carry its local commits to a PR branch (`carry-trunk`, invariant 11). The design and the rest of the
  release pipeline are in `docs/superpowers/specs/2026-10-15-release-pipeline-design.md`.

## 17. `finish`: one merged branch, outside a run

`git-sync.mjs finish <branch>` removes one merged branch, its worktrees and its copy on `origin`. It is no phase of §4 and asks no question: the caller asks
the user first, and calls it only on a yes. It runs from the main checkout; a linked worktree is refused (`linked-worktree`).

**Shared with `survey` and `apply`.** It fetches `origin`, then judges that one branch as `survey` does, and runs `apply`'s own removal and deletion steps,
which prove everything again right before they act (§10).

**Its own rules:**

- The merge is proved against `origin/<trunk>`, as for a PR-only trunk: it neither syncs the local trunk nor pushes it.
- Only a `merged` branch goes. `superseded`, stale and done-issue branches stay.
- The yes stands in for the decision round, so a worktree used in the last 24 hours may go. All else that keeps a branch still keeps it: an open PR on it or
  based on it, a locked or dirty worktree (ignored files that count included), a process in the worktree, a git operation in progress, the main checkout.
- A worktree goes without `--force`. It runs no `worktree prune`, which would reach other branches' worktrees. When a removal does not happen, no copy of the
  branch is deleted. The copy on `origin` also stays when the local branch has moved.
- It never checks out, rebases, commits or pushes the trunk, runs no checks, and touches no other branch, worktree or stash.

**Answer.** The usual JSON envelope with `finished`, `kept` (`{reason, detail}`, or null), `results` and `recovery`. Each deletion is appended to
`deleted.log`, as in invariant 7.

**No state file.** A full run may be part-way in the same state dir, between `survey` and `report`. So `finish` neither reads nor writes that run's state,
its own envelope included: a later phase or the report would otherwise act on, or print, what another call saw. The one thing it adds there is the
`deleted.log` lines, which are a ledger across runs.
