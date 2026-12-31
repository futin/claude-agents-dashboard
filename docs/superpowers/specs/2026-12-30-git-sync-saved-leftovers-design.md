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

## 1. A worktree with uncommitted edits, on a branch whose issue is done (R77)

With `--source github`, a branch whose issue is done but whose worktree is not clean is **saved, then removed**, when all of these hold:

1. Lines 1–5 of §5 "Issue done" hold (issue closed as completed 24 hours ago or more, tips between its creation and closing, PR answer known, not
   `protected`, local branch).
2. The bucket may be anything but `protected`, `merged` included: a `merged` branch with a dirty worktree is left out of the merged set today, so no
   standing flag takes it. A `merged` branch whose worktrees are all clean still belongs to the merged question, and an `unstarted` one (R50) is saved only
   when its worktrees hold no commit found nowhere else (`empty`), since the save keeps no reflog. A branch that qualifies here is in `issueDoneSet`, so it
   is in no question and not in the `--unattended` preset, which today removes a dirty worktree of a started merged branch without saving it: the save
   wins. A branch that fails a line stays under today's rules. The actions on a `merged` branch carry the `merged` basis, so `apply` proves the merge on
   `origin` again (§10, invariant 2) and also confirms the issue for the saved removal.
3. The worktree is idle, not locked, not in the middle of a rebase, bisect, merge, cherry-pick or revert, and no process runs in it.
4. Every changed or untracked file was last modified at or before the issue's closing. A deleted file is judged by its nearest existing directory. Accepted
   limit: a mode change, or a file moved in later with an old time, passes; its edit is still saved.
5. It holds no ignored file that counts as a change today (R14, R72), no unmerged index entry, and nothing whose content a commit of this repo cannot hold:
   an untracked nested repository (git would store only its commit id), a gitlink that HEAD does not have identically, in the files or in the index, or an
   initialised submodule, whose repository goes with the worktree. Nor an `assume-unchanged` or `skip-worktree` file that is there and differs from the
   index: `git status` and `git add -A` do not see it, so it would be neither saved nor missed.
6. Everything the save would commit passes the `stage-scan` rules (§8), the files and the index alike (a secret staged and then removed from the file is
   still in the index): a secret-, junk- or too-large hit keeps the worktree, and nothing of either reaches the object store before both are clean.

A branch with several worktrees goes only when each of them is saveable, or clean, idle and with no process in it.

**The save** is one commit whose tree is the worktree as it stands (tracked and untracked), whose first parent is the worktree's HEAD and whose second parent
is a commit of its index, held by `refs/git-sync/saved/<branch>/<YYYYMMDD-HHMMSS>` (UTC). The ref is created only when it does not exist, with `-2`, `-3`
and so on added otherwise, as for two worktrees of one branch saved in one second. It is built on a copy of the index: the worktree and its index stay
byte-identical. Files are stored as `git add` stores them, so line-ending conversion and clean filters apply (an accepted limit). `survey` runs the same
checks on temporary copies that it removes, and stores nothing. `git-sync` never pushes, prunes or deletes these refs, so a removal that fails after its save
leaves one ref per run.

**Apply** confirms the issue with GitHub again (R66), re-runs lines 3–6, writes the ref, then reads the worktree once more: only when it still passes lines 3
and 5 and matches the saved trees is it removed (`--force`), since an ignored file is in neither tree. Any doubt or failure skips the removal; a ref already
written stays. Neither the local branch nor its copy on `origin` is deleted unless every removal on that branch ran, on the `merged` basis too.

**Report:** each saved worktree gets a line with the ref and `git worktree add <path> <sha>`, also when its removal was then skipped, and `deleted.log` gets a line in its usual five fields, with
`saved` where `local` or `remote` stands and the sha of the saved commit.

## 2. A done branch that is only on `origin` (R78)

`--source github` also takes a remote-only branch into `issueDoneSet`: lines 1–4 of §5, judged on the remote tip, bucket neither `merged` nor `protected`.
Line 5 ("it exists locally") goes. It is deleted with the same lease and live re-checks as any `issue-done` remote deletion, and is skipped when a local
branch of that name has appeared since the survey. A downgraded repo keeps it, as today. The report gives its `git push origin <sha>:refs/heads/<name>` line.

The accepted risk: another machine's branch for a closed issue goes without a question, if nothing was committed to it after the closing. No ref holds its
commits afterwards, so the recovery line works only until git drops them, the cost R66 already accepts.

## 3. A PR into a branch that later reached the trunk (M7, R79)

A tip no proof holds is **merged** by M7 when both hold:

1. A merged PR whose base is a branch `B` other than the trunk covers the tip: its head is the tip, or has it as an ancestor.
2. A merged PR of head `B` into the trunk has, in the history of its final head, the merge commit of the first PR.

This narrows R15 as well as R74. One level only. GitHub names the candidates, by branch name (as M5) and by commit (as M6), and git checks ancestry, fetching
a head it lacks. `apply` proves it again. No answer proves nothing.
An open PR on the branch still wins. Accepted limit, as for M6: a revert made on `B` before it merged is not seen.

## 4. Say what holds a worktree (R80)

Three places name the processes that hold a worktree: a record's reason that says it is in use (`a process runs in its worktree`,
`issue #N closed, but its worktree is in use`), the report line of an `apply` removal skipped as `worktree-in-use`, and `## Not asked`, which gets a line
for every worktree a process runs in, detached ones and ones on an `active` branch included (today no line there mentions them; the section is in
`--no-questions` runs only). Each names up to three, oldest first, as `node (pid 41233, 3 days, port 3000)`, a younger process's age in hours or minutes: the program's name only, never its arguments, which can hold a token; its pid, its age, and a port
it listens on when there is one. On Linux the facts come from `/proc`, on macOS from `ps` and `lsof`. A fact that cannot be read is left out; the worktree
counts as in use as before. `git-sync` never stops a process.

## 5. List folders that are not worktrees (R81)

The report gets `## Not worktrees`: each directory directly under `<root>/.worktrees/` or `<root>/.claude/worktrees/` that is no registered worktree and holds
none. Listed only. The list is read when the report is written, after `apply`. The section is absent when there is none.

## Also changes

`SKILL.md` (the `--source github` text: what it now removes and where saved work goes, and that the nightly run of this flag does the same; the
`--no-questions` promise that a worktree with uncommitted files always stays, and the unattended preset's "with their clean worktrees", which both become
false with this flag, and the `deleted.log` format, which gains `saved`), `design.md` (§2, §4, §5, §7, §8, §10, §11, §12, §13, R77–R81), and the git-sync tests. Every rule line above gets a test that fails only that line and keeps the worktree or branch.

## Left to the builder

Function boundaries, the exact wording of reasons, and how `plan.json` carries a saved removal.
