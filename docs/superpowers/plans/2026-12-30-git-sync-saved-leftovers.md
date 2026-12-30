# git-sync: finish the leftovers of closed issues — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/git-sync --source github` also finishes the leftovers of closed issues: dirty worktrees (saved to a ref first), branches only on `origin`, and PRs
that reached the trunk through another branch; and it says what holds a worktree and which folders are no worktrees.

**Architecture:** Everything stays in the one engine file, next to the code it extends. A read-only `inspectWorktree` judges whether a dirty worktree can be
saved; `survey` uses it to fill `issueDoneSet`, and `apply` runs it again, writes the save and reads the worktree once more before `worktree remove --force`.
M7 is one more verdict beside M4–M6, fed by the same `gh` queries with one more field.

**Tech Stack:** Node ≥ 22.12, ESM, built-ins only, `node --test`, `gh`.

**Spec:** [docs/superpowers/specs/2026-12-30-git-sync-saved-leftovers-design.md](../specs/2026-12-30-git-sync-saved-leftovers-design.md). It adds to
`plugin/skills/git-sync/references/design.md`; "line 1" to "line 6" below are the six lines of its §1. "design §5 lines 1–4" means the lines of "Issue done" in `design.md`. Read both.

**This plan gives behaviour, signatures and exact test cases, not literal code.** That is the repo owner's rule and it overrides the writing-plans default of
tests as code. Each test case below is one `test()` named by its id and sentence; assert exactly the values given. Where the plan and the engine disagree, say so
instead of following the plan. Sizes are soft.

## Global Constraints

- Work only in the worktree `.worktrees/git-sync-saved-leftovers`, on `feat/git-sync-saved-leftovers`. No push, no PR, no `pnpm plugin:sync`. Never run the new
  code against a real checkout: tests run on the suite's temporary repos (`test/world.mjs`). Stop no process the test did not start.
- Paths below are relative to `plugin/skills/git-sync/` unless they start with `docs/`. The engine is `tools/git-sync.mjs`.
- ESM, no dependency, no semicolons, two-space indent, comments say why and wrap at 160 columns. Engine comments and `references/` cite `design.md` rulings
  (`R76`), never `docs/superpowers/`.
- Source guards in `test/guards/` pin the engine: git is started only in `git()`; `remove-worktree` is written only in `worktreeRemoval`; every `spawnSync` has a
  timeout; `gh` is never asked once per branch (use `prLists` for a set); a call that passes paths after `'--'` uses `--literal-pathspecs`; no short ref names
  from git. Run `for f in test/guards/git-sync-*.test.ts test/guards/git-ref-names.test.ts test/guards/spawn-error.test.ts; do npx tsx "$f"; done` from the
  repo root after each engine task (read `package.json` first and use its runner when it differs).
- Without `--source github`, nothing is saved or removed that is not today: §1 and §2 are behind that flag. M7, the process names and `## Not worktrees` are not.
- A commit a task makes is `feat(git-sync): …` (`docs(git-sync): …` for Task 7) and ends with `Co-Authored-By: Claude Sonnet 5.6 <noreply@anthropic.com>`. `git add <files>` and `git commit` are
  separate commands.
- A task runs its own test files and the existing ones it touches (`node --test <files>`); the whole suite (~4 min) runs in Task 8, in the background.

## Review Focus

1. A worktree path or branch name with a space: the report's `git worktree add` line must be shell-quoted (SW12).
2. No git identity, or `commit-tree` or `update-ref` failing: the worktree stays, never removed unsaved (SW18).
3. `git mv` in a dirty worktree: the old path is a deletion, judged by its directory, and the save holds the new one (SW6).
4. A symlink that points outside the worktree: saved as a link, never followed or read (SW7).
5. A process that ends between the check and the reading of its facts: the worktree still counts as in use and the line still names the pid (P2).

---

### Task 1: M7 — a PR into a branch that later reached the trunk (R78)

**Files:** Modify `tools/git-sync.mjs` (the PR queries, `prAnswer`, `commitPrs`, the verdicts, `branchRecords`, `mergedOnOrigin`); Create `test/stacked.test.mjs`.

**Interfaces — Produces:**
- Both PR queries and the commit query also read `mergeCommit { oid }` (`gh pr list --json …,mergeCommit`).
- A list answer is `{ state, number, merged, stacked }`: `stacked` holds the PRs that are `MERGED`, have a base other than the trunk, and have a full-sha
  `headRefOid` and `mergeCommit.oid`. `NO_PRS.stacked` is `[]`. `commitPrs` answers both kinds per sha.
- A verdict `{ state: 'merged-stacked', number: <first PR>, base: <B>, via: <B's PR> }`, proof `M7`.

**Behaviour:**
- M7 is tried for a tip only when no other verdict proves it and the branch's list `state` is `none` (no open PR, answered). Candidates are the branch's own
  `stacked` and the `stacked` of the tip's commit lookup.
- A candidate covers the tip when its head is the tip or `belowPrHead` says the tip is below its head.
- The PRs of the candidates' base branches are read with one `prLists` call for all of them (not one per branch). A base proves the candidate when one of its
  `merged` (into the trunk) PRs has the candidate's `mergeCommit.oid` as its head or below it (`belowPrHead`).
- One level only: the base's own `stacked` PRs are never followed. A lookup without an answer proves nothing.
- A record's reason is exactly `merged: PR #7 into feat/base, which PR #8 brought into main (M7)`.
- R71: an M7 proof through a PR of the branch's own name counts as the branch's own work, as `ownPr` does for M4 and M5.
- `apply` proves it again: the same verdict from live lists, else `not-merged-on-origin`.

**Fixture** (`stacked(t, opts)`): `feat/base` from `main`; `feat/child` from it, one commit `fix: child` adding `child.txt`, pushed; PR #7 (head = child tip,
base `feat/base`, mergeCommit = a commit on `feat/base` holding `child.txt`); PR #8 (head = `feat/base`'s final head, base `main`); `main` gets the content with
a change so that M1–M3 do not hold (as `inRunBranch` in `test/landed.test.mjs` does); `refs/pull/7/head` and `refs/pull/8/head` pushed to origin; local
`feat/base` deleted, locally and on origin, unless a case needs it.

- [ ] **Step 1: Write the tests** (they fail: no `M7`)

| id | sentence | assertions |
| --- | --- | --- |
| M7.1 | a PR into a branch whose own PR reached the trunk proves the tip, and both sides go | record `[bucket, proof, local.proof, remote.proof]` = `['merged','M7','M7','M7']`; reason exactly as above with #7 and #8; survey/plan/apply gives `delete-remote` done, `delete-local` done |
| M7.2 | a tip below the first PR's head is proven too | the PR head has one more commit than the branch; `M7` |
| M7.3 | a branch renamed before its PR is proven through the commit lookup | candidates only in `commits`; `M7` |
| M7.4 | no proof: every line that is missing | each gives `['active', null]`: PR #8 open; PR #8 into `feat/other` (two levels); PR #8's head without the merge commit (the base merged before the child); PR #7 closed; PR #7 whose head does not hold the tip; PR #7 without `mergeCommit`; no PR for the base; the commit lookup failing when the candidate is only there |
| M7.5 | an open PR of the branch wins | bucket `protected` |
| M7.6 | apply asks again | survey and plan, then `ghKnows({})`: both actions skipped `not-merged-on-origin` |
| M7.8 | a proof through the branch's own PR counts as its own work | a child branch with `oddReflog` (as in `test/landed.test.mjs`) and PR #7 under its own name: record `[bucket, proof, unstarted]` = `['merged','M7',false]` |
| M7.7 | the base branches are asked about in one call | two child branches on two bases; the recorded `gh` calls hold one query naming both bases, and none `pr list --head feat/base` |

- [ ] **Step 2: Run** `node --test plugin/skills/git-sync/test/stacked.test.mjs` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** that file plus `test/pr.test.mjs test/landed.test.mjs test/proofs.test.mjs test/m5.test.mjs` and the guards — PASS.
- [ ] **Step 5: Commit** `feat(git-sync): follow one level of stacked PRs (M7)`.

### Task 2: List folders that are not worktrees (R80)

**Files:** Modify `tools/git-sync.mjs` (`report`); Test `test/report.test.mjs`.

**Behaviour:** the report gets `## Not worktrees` after `## Worktrees`, one `- <absolute path>` per directory directly under `<root>/.worktrees/` or
`<root>/.claude/worktrees/` that is no registered worktree and holds none, sorted. Registered paths come from `git worktree list --porcelain`, compared by real
path, read when the report is written. A file or a symlink is not listed. No section when there is none, and none when the list cannot be read.

- [ ] **Step 1: Write the tests**

| id | sentence | assertions |
| --- | --- | --- |
| R80.1 | only directories that are no worktree and hold none are listed, and all stay | `.worktrees/old/file.txt`, `.worktrees/feat/live` (a registered worktree), `.claude/worktrees/gone`, `.worktrees/note.txt`, `.worktrees/link` → elsewhere: the section is exactly the two lines for `.claude/worktrees/gone` and `.worktrees/old`, in that order; every path still exists |
| R80.2 | no such directory, no section | no `.worktrees` at all, and one holding only a registered worktree: report has no `## Not worktrees` |

- [ ] **Step 2: Run** `node --test plugin/skills/git-sync/test/report.test.mjs` — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(git-sync): list folders in the worktree directories that are no worktree`.

### Task 3: Name the processes that hold a worktree (R79)

**Files:** Modify `tools/git-sync.mjs` (`processCwds`, `worktreeInUse`, `listWorktrees`, `worktreeAt`, `issueCheck`, `withUse`, `unaskedLines`,
`removeWorktree`); Test `test/landed.test.mjs` (update its R75 assertions), new `test/processes.test.mjs`.

**Interfaces — Produces:**
- `processCwds(repo)` → `[{ pid, cwd }]` or `null` (Linux `/proc`; else `lsof -Fpn`, whose `p` lines give the pid).
- `worktreeAt` also returns `rested` (today it does not, and `idleTree` reads a missing one as idle).
- A worktree in use also carries `processes: [{ pid, name, seconds, port }]`, at most three, oldest first (equal ages: lower pid first); an unread fact is `null`.
- `export function processText(p)` → e.g. `node (pid 41233, 3 days, port 3000)`.

**Behaviour:**
- `name` is the program's name only: Linux `/proc/<pid>/comm`; macOS the base name of `ps -o comm= -p <pid>`. Never the arguments, anywhere.
- `seconds` is the process's age: Linux from field 22 of `/proc/<pid>/stat` with `/proc/uptime` and `getconf CLK_TCK` (100 when unread); macOS from
  `ps -o etime= -p <pid>`. `port` is one it listens on over TCP, the lowest: Linux by the socket inodes in `/proc/<pid>/fd` against `/proc/net/tcp` and `tcp6`
  (state `0A`); macOS `lsof -nP -a -p <pid> -iTCP -sTCP:LISTEN -Fn` (without `-P` port 3000 prints as `hbci`). Every call has the existing process-check timeout.
- Text: `<name> (pid <n>, <age>, port <p>)`; no name → `process`; no age or port → that part left out. Age, floored: under 60 s `under a minute`; else
  `1 minute` / `N minutes` under an hour, `1 hour` / `N hours` under a day, else `1 day` / `N days`. Several are joined by `, `.
- The three places of spec §4: `a process runs in its worktree: <text>`; `issue #N closed, but its worktree is in use: <text>`; a removal skipped as
  `worktree-in-use` carries `<text>` as its `detail`; and `## Not asked` gets `worktree kept: <path> (on <branch> | detached at <7>, …) — a process runs there:
  <text>` for every worktree with `inUse === true`, after the existing lines. "Could not tell" wording is unchanged.
- The facts are read only for a worktree that is in use.

- [ ] **Step 1: Write the tests**

| id | sentence | assertions |
| --- | --- | --- |
| P1 | a process is written as name, pid, age and port | `processText` over `{41233,'node',259200,3000}` → `node (pid 41233, 3 days, port 3000)`; `{5,'sleep',59,null}` → `sleep (pid 5, under a minute)`; `{5,'sh',3600,null}` → `sh (pid 5, 1 hour)`; `{5,'sh',120,null}` → `sh (pid 5, 2 minutes)`; `{5,'sh',60,null}` → `1 minute`; `{5,'sh',7200,null}` → `2 hours`; `{5,'sh',86400,null}` → `1 day` |
| P2 | a fact that cannot be read is left out | `{5,null,null,null}` → `process (pid 5)` |
| P3 | the reason names the process in the worktree | a `/bin/sleep` child with cwd in the worktree: the reason ends `; a process runs in its worktree: sleep (pid <its pid>, under a minute)`; `inUse === true` |
| P4 | a listening port is named, and no argument ever is | a `node -e` child with the argument `secret-token-abc`, listening on the first free of 3000, 8080, 8021, 4444 (ports with service names; skip if none is free): the reason holds `port <n>` and `node (pid`; the survey JSON and the report do not hold `secret-token-abc` |
| P5 | a detached worktree in use gets its own line under Not asked | `--no-questions` report holds `worktree kept: <path> (detached at <7>, clean) — a process runs there: sleep (pid <pid>, under a minute)` |
| P6 | the skipped removal says who | a process started after `plan`: the `remove-worktree` result is `skipped`, `worktree-in-use`, and the report line ends `: sleep (pid <pid>, under a minute)` |
| P7 | three at most, oldest first | four children started 1.1 s apart: three named, in the order they were started |
| P8 | facts that cannot be read are left out in a survey | macOS only (skip on Linux): a `ps` on `PATH` that prints nothing and exits 1: the reason holds `process (pid <pid>)`; `inUse === true` |

- [ ] **Step 2: Run** `node --test plugin/skills/git-sync/test/processes.test.mjs` — FAIL. **Step 3: Implement.**
- [ ] **Step 4: Run** that file plus `test/landed.test.mjs test/apply.test.mjs test/report.test.mjs` and the guards — PASS.
- [ ] **Step 5: Commit** `feat(git-sync): name the processes that hold a worktree`.

### Task 4: A done branch that is only on `origin` (R77)

**Files:** Modify `tools/git-sync.mjs` (`issueCheck`, `buildPlan`, `readPlan`, `deleteRemote`, `REASON_TEXT`); Test `test/issue.test.mjs`.

**Behaviour:**
- With `--source github`, a record with no `local` whose bucket is neither `merged` nor `protected` is asked about and judged on its remote tip (design §5 lines
  1–4). A downgraded repo has no such record.
- Its action is `delete-remote` with basis `issue-done` and `localTip: null`. `readPlan` accepts `localTip` null or a full sha on that basis, nothing else.
- `apply` skips it as `local-branch-appeared` (report text `a local branch of that name has appeared since the survey`) when `refs/heads/<name>` exists. Every
  other live re-check and the lease are unchanged.

- [ ] **Step 1: Write the tests**

| id | sentence | assertions |
| --- | --- | --- |
| IS22 | a done branch only on origin goes, with its recovery line | `issueDoneSet` = `['backlog/901']`; the one action is `{kind:'delete-remote', target:'backlog/901', expectTip:<sha>, basis:'issue-done', issue:901, localTip:null}`; apply done; origin has no such ref; report holds `- backlog/901 (issue #901 closed) — remote` and `git push origin <sha>:refs/heads/backlog/901`; `deleted.log` has a `remote` line |
| IS7 | (update) `other/819`, only on origin, is now done | it leaves the `kept` map and joins the done set and its `delete-remote` |
| IS23 | every other line keeps it | one each, `issueDoneSet` = `[]` and the ref stays: issue open; closed 2 hours ago; a commit after the closing; an open PR; no gh answer; no `--source github`; a `merged` one (it stays under the merged rules) |
| IS24 | a local branch made since the survey keeps the remote one | skipped `local-branch-appeared`; origin keeps the ref |
| IS25 | a downgraded repo keeps it | `git-sync.push=false`: not in `issueDoneSet`, no action |

- [ ] **Step 2: Run** `node --test plugin/skills/git-sync/test/issue.test.mjs` — FAIL. **Step 3: Implement.** **Step 4: Run** it plus `test/plan.test.mjs
  test/apply.test.mjs` — PASS.
- [ ] **Step 5: Commit** `feat(git-sync): delete a done branch that is only on origin`.

### Task 5: Judge and save a dirty worktree (R76, the mechanism)

**Files:** Modify `tools/git-sync.mjs` (beside `stageScan`, reusing `objectQuarantine`, `scanPaths`, `judgeBeforeAdd`, `addAll`, `scanStaged`); Create
`test/saved.test.mjs`.

**Interfaces — Produces:**
- `export function inspectWorktree(repo, wtPath, closedAt, { store = false } = {})` → `{ why }` or `{ head, tree, indexTree }`. `repo` is what `repo()`
  returns (its `config` carries `git-sync.disposable`, its `root` is the main tree `isLeftover` compares with); the scan functions get it with `root: wtPath`;
  `closedAt` is epoch seconds. It writes nothing but objects, and those only with `store: true` and only when nothing refused it.
- `export function saveWorktree(repo, branch, snapshot, now = new Date())` → `{ ref, sha }`; throws when a commit or the ref cannot be written.

**Behaviour:**
- `why` is exactly one of, checked in this order: `is in the middle of a git operation` (any of `IN_PROGRESS_MARKERS` in the worktree's git dir; a
  bisect just started keeps its branch checked out, so `inProgress` does not see it) · `has ignored files` (a `!!` entry that `isLeftover` does not excuse) · `has unmerged files` · `holds a nested
  repository or submodule` · `has an edit hidden from git` · `has a file changed after the issue closed` · `holds a secret, junk or too large file` · `could not
  be checked` (any git or file error).
- Nested repository or submodule: a `160000` entry, in the index or in the worktree's tree, that `HEAD` does not hold with the same sha; any `160000` entry
  whose directory has a `.git`; or a non-empty `<the worktree's git dir>/modules`.
- Hidden edit: an entry `git ls-files -v` marks lower case or `S` whose file is there and whose `hash-object` differs from the index sha.
- Changed after closing: for each non-ignored `status --porcelain=v1 -z --untracked-files=all --no-renames` entry, `floor(mtime/1000) > closedAt`, by `lstat`;
  a path that is gone is judged by its nearest existing directory.
- Scan: on a copy of the index, in an object quarantine as `stageScan` does: `scanStaged` on the copy as it is (the index side), then `judgeBeforeAdd` and
  `add -A`, then `scanStaged` again. Any hit or early hit refuses. `indexTree` is `write-tree` of the copy before the add, `tree` after it. The real index is
  never written; the copy's name differs from `stageScan`'s.
- `saveWorktree`: `commit-tree` of `indexTree` (parent `head`, message `git-sync: index of <branch>`), then of `tree` (parents `head` and that commit, message
  `git-sync: saved worktree of <branch>`), then `update-ref` creating only: `refs/git-sync/saved/<branch>/<YYYYMMDD-HHMMSS>` in UTC, then `-2`, `-3`, … when it
  exists. Mutating calls carry `SAFE_MUTATE_CONFIG`.

- [ ] **Step 1: Write the tests** (unit, on a worktree of `backlog/901` in a temporary world; files get times 5 days back, `closedAt` is 3 days back)

| id | sentence | assertions |
| --- | --- | --- |
| SW1 | a save holds the files, and its second parent the index | a tracked file changed, one staged then changed again, an untracked binary file: `git show <sha>:<path>` gives the worktree bytes for all three, `<sha>^2:<path>` the staged bytes; `<sha>^1` = HEAD; `<sha>^2^1` = HEAD |
| SW2 | nothing of the worktree changes | index bytes, `status --porcelain` and HEAD equal before and after inspect and save |
| SW3 | a look without store leaves the object store as it was | `git count-objects -v` equal before and after |
| SW4 | two saves in one second both keep their ref | same `now`: the second ref is the first plus `-2`, and the first still names its sha |
| SW5 | each refusal gives its reason and stores nothing | the `why` values above, one case each: a merge, a cherry-pick and a revert stopped before their commit; a `git bisect start`; an initialised submodule; a git that fails on `ls-files` (`could not be checked`); an ignored `.env` main lacks; an unmerged index; an untracked nested repo with a commit; a gitlink staged in the index; an `assume-unchanged` and a `skip-worktree` file changed (two cases); a file touched after closing; a deleted file whose directory was touched after closing; a key in a changed file; a key staged and then removed from the file; an untracked junk directory; a file over the size limit. In each, `count-objects` is unchanged |
| SW6 | a `git mv` with old times passes, and the save holds the new name only | `tree` lists the new path, not the old |
| SW7 | a symlink out of the worktree is saved as a link | entry mode `120000`, its blob is the target text |
| SW8 | what is no change passes | a flagged file left as it is; an ignored `node_modules/`; an ignored directory named in `git-sync.disposable`; an ignored file the main tree has with the same content; a deleted file under an untouched directory |

- [ ] **Step 2: Run** `node --test plugin/skills/git-sync/test/saved.test.mjs` — FAIL. **Step 3: Implement.**
- [ ] **Step 4: Run** it plus `test/stage-scan.test.mjs` and the guards — PASS.
- [ ] **Step 5: Commit** `feat(git-sync): judge and save a dirty worktree`.

### Task 6: Save then remove, in survey, plan, apply and report (R76)

**Files:** Modify `tools/git-sync.mjs` (`survey`/`issueCheck`, `offered`, `buildPlan`/`worktreeRemoval`, `readPlan`, `issueNow`, `removeWorktree`,
`deleteRemote`, `worktreeLines`, `withUse`, `REASON_TEXT`); Test `test/world.mjs` (a `git` wrapper that runs a planted shell line before or after a matching
call), `test/saved.test.mjs`, `test/issue.test.mjs` (IS7, IS17, IS20 and any other that pins the old reason).

**Interfaces — Consumes:** Task 5's two functions; Task 3's `processes`; Task 4's `localTip: null`.

**Behaviour:**
- `issueCheck` also asks about a `merged` branch with a dirty worktree. For a branch whose issue passes design §5 lines 1–4 and that has a dirty worktree, each dirty one
  must be idle (`idleTree`), and pass `inspectWorktree` (no store); each clean one must be idle too (`!prunable` ones need `idleTree`), so a process or a
  recent use in any of them keeps the branch. The first failure is the kept reason: `issue #N closed, but its worktree <why>`, or
  `… was used in the last 24 hours`, or the existing in-use text. It replaces `has uncommitted or ignored files`. A `merged` `unstarted` branch needs `empty`.
- A branch that passes is in `issueDoneSet`, and in no question, no `merged` count and no unattended answer.
- `withUse` adds nothing to a reason that already says why its worktree keeps it (the in-use and the used-recently texts).
- `plan`: when the branch's bucket is `merged`, every action on it, a clean worktree's removal included, has basis `merged` and its `proof`; else basis
  `issue-done`. A dirty worktree's removal is `{kind:'remove-worktree', …, force:true, expectDirty:<n>, basis, issue:N, branch, save:true}`, and a
  `delete-remote` of a branch with a saved removal carries `localTip`. `readPlan` wants an integer `issue` and a `branch` on `save: true`.
- `apply`, for `save: true`: confirm the issue (also on the `merged` basis); the existing checks in their order, plus idleness (`worktree-used-recently`);
  `inspectWorktree(…, {store:true})` → a `why` is `skipped`, `not-saveable`, detail = why; `saveWorktree`; append `deleted.log` side `saved`; then inspect once
  more without store — a `why` (an ignored file written meanwhile, a new merge), use, a lock, or a different `head`, `tree`, `indexTree` or dirty count is
  `skipped`, `worktree-changed`; then
  `worktree remove --force`. The result carries `saved: { ref, sha }` whenever a ref was written, whatever the status. A failed save is `failed`, `save-failed`.
- A `delete-remote` with `localTip` runs the same `localHeld` check whatever its basis, so a branch whose removal did not run keeps both copies.
- Report, `## Worktrees`: done → `- <path>: removed, its edits saved as <ref>`; else the usual line plus `; a copy is saved as <ref>`. Both are followed by
  an indented `` `git worktree add <shell-quoted path> <sha>` `` line. New reason texts: `not-saveable` "its edits cannot be saved", `save-failed` "saving its
  edits failed", `worktree-used-recently` "used in the last 24 hours".

- [ ] **Step 1: Write the tests** (CLI, `--source github --no-questions`, issue 901 closed 3 days ago)

| id | sentence | assertions |
| --- | --- | --- |
| SW10 | a dirty worktree of a done issue is saved, removed, and its branch deleted | `issueDoneSet` = `['backlog/901']`; no question; the actions have the shapes above; results `remove-worktree` done, `delete-local` done; the directory is gone; the ref holds the edit |
| SW11 | the report and the log say where the edits went | the two report lines exactly; `deleted.log` has a five-field line with `saved` and the ref's sha |
| SW12 | a path with a space gives a command that works | worktree `wt x`: running the printed `git worktree add` line brings back the edited file |
| SW13 | each line alone keeps the worktree and branch, and writes no ref | one each: a file newer than the closing (reason `issue #901 closed, but its worktree has a file changed after the issue closed`); a key (`… holds a secret, junk or too large file`); an ignored file; a worktree used recently (`GIT_SYNC_WORKTREE_REST_SECS=86400`); a process in it; issue open; no `--source github` |
| SW14 | one worktree that cannot be saved keeps the whole branch | two worktrees, one with a key: not in `issueDoneSet`, both directories stay; and again with a second, clean worktree that a process runs in |
| SW15 | a merged branch with a dirty worktree is saved on the merged basis, both sides go | a second, clean worktree of it too; every action carries `basis:'merged'`; one ref; local and origin branch gone |
| SW16 | a merge that is only on the local trunk keeps it | `skipped`, `not-merged-on-origin`; directory stays; no ref |
| SW17 | a merged branch that may hold a commit found nowhere else is kept | unstarted and not `empty`: not in `issueDoneSet` |
| SW18 | a save that cannot be written removes nothing | `commit-tree` made to fail, and in a second case `update-ref`: `failed`, `save-failed`; directory stays; `delete-local` skipped |
| SW21 | neither copy of the branch goes when its removal did not run | a merged branch with a saved removal whose issue is reopened after `plan`: `remove-worktree` `issue-not-confirmed`, `delete-remote` `checked-out-in-worktree`, origin keeps the ref |
| SW19 | apply looks again | after `plan`, one each: the issue reopened → `issue-not-confirmed`; apply run with `GIT_SYNC_WORKTREE_REST_SECS=86400` → `worktree-used-recently`; a new secret in a changed file with the same dirty count → `not-saveable`; no ref, directory stays |
| SW20 | a change between the save and the removal keeps the worktree | a hook that writes to the worktree after the ref is created (the new wrapper, on `update-ref`), one case a tracked file, one a new ignored `.env`: `skipped`, `worktree-changed`; the file and the ref stay; the report gives the copy's ref |

- [ ] **Step 2: Run** `node --test plugin/skills/git-sync/test/saved.test.mjs` — FAIL. **Step 3: Implement.**
- [ ] **Step 4: Run** `test/saved.test.mjs test/issue.test.mjs test/landed.test.mjs test/apply.test.mjs test/plan.test.mjs test/report.test.mjs
  test/auto.test.mjs test/e2e.test.mjs` in the background, and the guards — PASS.
- [ ] **Step 5: Commit** `feat(git-sync): save and remove the dirty worktrees of closed issues`.

### Task 7: SKILL.md and the design reference

**Files:** Modify `SKILL.md`, `references/design.md`.

- [ ] `SKILL.md`: the `deleted.log` format gains `saved` beside `local|remote`; the `--source github` bullet says it also saves then removes dirty worktrees (where the copy goes: `refs/git-sync/saved/…`, and the report's
  command to get it back), deletes a done branch that is only on `origin`, that the lines that keep a branch are now those of spec §1, and that a scheduled run
  with this flag does the same. Correct `--no-questions` ("A worktree with uncommitted files always stays" now has this one exception) and the unattended
  paragraph of phase 4. Say that the model never pushes or deletes a `refs/git-sync/` ref. The four hard rules stay word for word (`test/skill.test.mjs`).
- [ ] `references/design.md`: §2 goals, §5 (M7 row, "Issue done", the saved removal, processes), §7, §8 (the scan's further user), §10 (invariants: what a
  saved removal must hold before `--force`), §4 (what `survey` writes and removes), §11 (new reason codes), §12 (new report lines and `## Not worktrees`), §13, and rulings R76–R80 after R75, each one
  sentence of what and why, noting that R76/R77 narrow R66 and R78 narrows R74 and R15.
- [ ] Run `node --test plugin/skills/git-sync/test/skill.test.mjs` and `npx tsx test/guards/plugin-manifest.test.ts` — PASS. Commit
  `docs(git-sync): the cleanup of closed-issue leftovers`.

### Task 8: Whole suite

- [ ] `pnpm test:skills` in the background — all pass. `pnpm typecheck` — clean. `pnpm test` is left to CI. Fix what fails, commit.
