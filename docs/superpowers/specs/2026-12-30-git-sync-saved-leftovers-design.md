# git-sync: finish the leftovers of closed issues — design

Adds to `plugin/skills/git-sync/references/design.md`; that spec still holds for everything not said here.

## Intent

A run of `/git-sync --auto-merged --auto-clean --source github --no-questions` on `backlog-manager` (2026-12-30) kept 19 branches. Ten were dead leftovers it
had no rule for: worktrees with half-done edits for issues that had since shipped, a branch only on `origin` for a closed issue, a branch whose PR went into
another branch that then reached `main`, and a forgotten dev server that made a worktree "in use" without saying which process.

**Goals:** those leftovers go (or explain themselves) in the same command, and nothing removed is lost. **Non-goals:** no new flag; no process is ever
stopped; no folder git does not know as a worktree is ever deleted. **Anti-goal:** a run that removes work somebody is still doing.

## Approaches considered

- **Dirty worktrees of closed issues:** a new opt-in flag; part of `--source github`; or ask each time. **Picked: part of `--source github`** (the user's
  call), so the command already in use covers it. The price: its next run removes such worktrees, after saving them, without a question.
- **Saving the edits:** patch files in a backup folder, or a commit held by a ref. **Picked: a ref.** It keeps binary files and modes, survives `git gc`,
  and needs no folder that somebody must clean or that preflight might clear.
- **Branches only on `origin`:** same flag, a separate flag, or leave them. **Picked: same flag** (the user's call).
- **Stacked PRs:** follow one level, or keep #1042's "not followed". **Picked: one level** (the user's call, which narrows R74).

## 1. A worktree with uncommitted edits, on a branch whose issue is done (R76)

With `--source github`, a branch whose issue is done but whose worktree is not clean is **saved, then removed**, when all of these hold:

1. Lines 1–5 of §5 "Issue done" hold (issue closed as completed 24 hours ago or more, tips between its creation and closing, PR answer known, not
   `protected`, local branch).
2. The bucket may be anything but `protected`, `merged` included: a `merged` branch with a dirty worktree is left out of the merged set today, so no other
   rule takes it. A `merged` branch whose worktrees are all clean still belongs to the merged question.
3. The worktree is idle, not locked, not mid-operation, and no process runs in it.
4. Every changed or untracked file was last modified at or before the issue's closing. A deleted file is judged by its nearest existing directory.
5. It holds no ignored file that counts as a change today (R14, R72), no unmerged index entry and no submodule change. Those cannot be saved, or must not be.
6. The untracked and changed files pass the `stage-scan` rules (§8): a secret-, junk- or too-large hit keeps the worktree.

A branch with several worktrees goes only when each of them is clean or saveable.

**The save** is one commit whose tree is the worktree as it stands (tracked and untracked), whose first parent is the worktree's HEAD and whose second parent
is a commit of its index, held by `refs/git-sync/saved/<branch>/<YYYYMMDD-HHMMSS>`. It is built on a copy of the index: the worktree and its index stay
byte-identical. `git-sync` never pushes, prunes or deletes these refs.

**Apply** confirms the issue with GitHub again (R66), re-runs lines 3–6, writes the ref, then reads the worktree once more: only when it still matches the
saved trees is it removed (`--force`). Any doubt or failure skips the removal; a ref already written stays. The branch is deleted only when its removal ran.

**Report:** each saved worktree gets a line with the ref and `git worktree add <path> <sha>`, and `deleted.log` gets a `saved` line.

## 2. A done branch that is only on `origin` (R77)

`--source github` also takes a remote-only branch into `issueDoneSet`: lines 1–4 of §5, judged on the remote tip, bucket neither `merged` nor `protected`.
Line 5 ("it exists locally") goes. It is deleted with the same lease and live re-checks as any `issue-done` remote deletion, and is skipped when a local
branch of that name has appeared since the survey. A downgraded repo keeps it, as today. The report gives its `git push origin <sha>:refs/heads/<name>` line.

The accepted risk: another machine's branch for a closed issue goes without a question, if nothing was committed to it after the closing.

## 3. A PR into a branch that later reached the trunk (M7, R78)

A tip no proof holds is **merged** by M7 when both hold:

1. A merged PR whose base is a branch `B` other than the trunk covers the tip: its head is the tip, or has it as an ancestor.
2. A merged PR of head `B` into the trunk has, in the history of its final head, the merge commit of the first PR.

One level only. GitHub names the candidates and git checks ancestry, fetching a head it lacks, as for M5/M6. `apply` proves it again. No answer proves nothing.
An open PR on the branch still wins. Accepted limit, as for M6: a revert made on `B` before it merged is not seen.

## 4. Say what holds a worktree (R79)

Where a record's reason or a `## Not asked` line says a process runs in a worktree, it names up to three of them, oldest first: command, pid, age, and the
port it listens on when there is one. On Linux the facts come from `/proc`. A fact that cannot be read is left out; the worktree counts as in use as before.
`git-sync` never stops a process.

## 5. List folders that are not worktrees (R80)

The report gets `## Not worktrees`: each directory directly under `<root>/.worktrees/` or `<root>/.claude/worktrees/` that is no registered worktree and holds
none. Listed only. The section is absent when there is none.

## Also changes

`SKILL.md` (the `--source github` text: what it now removes and where saved work goes, and that the nightly run of this flag does the same), `design.md`
(§5, §7, §10, §12, R76–R80), and the git-sync tests. Every rule line above gets a test that fails only that line and keeps the worktree or branch.

## Left to the builder

Function boundaries, the exact wording of reasons, and how `plan.json` carries a saved removal.
