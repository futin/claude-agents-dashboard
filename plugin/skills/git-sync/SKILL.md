---
name: git-sync
description: >
  Does the repo's git chores in one pass, safely across two machines that share a remote: commits whatever work is lying around behind a
  secret/junk scan, syncs the trunk with origin, runs the repo's checks, pushes the trunk when they are green, and prunes branches proven merged
  (squash and rebase merges included), stale branches, leftover worktrees and stashes. Use on /git-sync, "sync the repo", "clean up the repo", "tidy branches",
  "do the git chores", or "prune merged branches". Every deletion, push of a branch and stash change is asked first, in one decision round,
  and re-proven right before it runs; anything the user did not choose is kept. With nobody there to answer, only merged work is cleaned up, and with
  `--source github` also branches whose GitHub issue is done; `--no-questions` asks nothing.
trigger: /git-sync
---

# git-sync

One run inside one repo ends with the trunk checked out, synced, verified and pushed when allowed, and every branch, stash and worktree either kept or
removed because the user chose it. The engine `tools/git-sync.mjs` does every git operation, one subcommand per phase, and prints one JSON envelope
per call; this procedure runs those calls in order and owns only three judgement steps: the commit message, the decision round, and relaying the report.
`references/design.md` is the spec and records every ruling the engine was built to.

Every call below may take `--cwd <dir>` to point at the repo; without it the engine uses the current directory. Each call prints
`{ "ok": true, "cmd": …, …payload }` or `{ "ok": false, "cmd": …, "stop": …, "detail": … }`, and mirrors it into `<stateDir>` as `<cmd>.json`.
Exit code 0 is `ok: true` and 2 is a stop. Exit code 1 prints nothing on stdout and means one of two things, told apart by stderr:

- stderr starts with `Usage:`: your own call was malformed (an unknown subcommand, a misplaced `--answers`, `--unattended` or `--plan`). Fix the call and run it
  again, once. It is not a stop.
- anything else, usually a stack trace: an engine failure. Stop the flow there, never re-run or work around it, run `report`, and relay the report
  together with the first line of stderr. The engine records the failure before it dies, so the report opens with `Stopped at <cmd>: engine-failure`; when
  `apply` fails part-way it warns `apply stopped early` instead and lists what was already done.
  After a failure in `apply` the report may be incomplete: `<stateDir>/deleted.log` is the durable record of every deletion and every saved worktree, one
  tab-separated `<time> <host> <branch> <local|remote|saved> <sha>` line each, kept across runs. A `saved` line deletes nothing: its sha is the commit that
  holds a worktree's uncommitted files. Name the log to the user alongside the report.

**The state dir.** `<stateDir>` below always means preflight's `stateDir`, the absolute path in preflight's payload. Take it from there and never
build it yourself: it sits under the git common dir, which is not always `<root>/.git`. Preflight clears it at the start of every run, keeping only
`deleted.log`, `last-report.md` and `install-pending` (a dependency install that is still owed; `verify` runs it and removes the file).

## Options

`/git-sync` takes four opt-in flags. Pass each one, as typed, to `survey` (phase 3) and nowhere else. None of them lowers a safety check: `apply` checks
every deletion they name again right before it runs, exactly as it does for one the user ticked.

- `--auto-merged`: delete every branch proven merged, with its clean worktrees, without asking the `merged` question. That includes a worktree somebody made and
  never used. A worktree used in the last 24 hours is still asked about, and so is one that holds a commit found nowhere else.
- `--auto-clean`: remove every clean worktree on a superseded, abandoned or gone-unproven branch (the branch is kept), and delete a superseded branch
  when all its worktrees are clean. Without asking those questions. Never touches a dirty worktree, a detached one, an active or protected branch,
  or an abandoned or gone-unproven branch itself.
- `--source github`: delete every branch whose GitHub issue is done, with its worktrees and its copy on `origin`, without asking. `github` is the only
  value: when the user typed another one, or none, leave the flag out and say so; never put `github` there for them. The issue is the number that starts the
  last part of the branch name, as in `backlog/864` or `fix/127-probe`. It is done when it was closed as completed at least 24 hours ago by someone with
  write access to the repo, and the last commit of each copy of the branch lies between the issue's creation and its closing. This is no merge proof: the
  commits are usually on no other branch. The
  recovery line in the report brings them back, but only for some weeks, until git drops commits that no branch holds.
  - A done branch that is only on `origin` goes too. Nothing checks whether a local branch of another name tracks it.
  - A worktree of a done branch with uncommitted files is **saved, then removed**. The save is a commit of its tracked and untracked files under
    `refs/git-sync/saved/<branch>/<time>`, and the report prints the `git worktree add` command that brings them back. Nothing in git-sync pushes or removes
    that ref.
  - A merged branch counts only when a worktree of it has uncommitted files; with clean worktrees it belongs to the `merged` question.
  - A branch is always kept when it has an open PR, has a copy on `origin` that an open PR uses as its base, is checked out here or in a locked worktree, has
    a commit newer than the closing or older than the issue, has a process running in a worktree of it, or GitHub gave no answer, also about whether the
    person who closed the issue has write access.
  - A branch with a worktree to save is also kept when a worktree of it was used in the last 24 hours, may hold a commit found nowhere else, is in the middle
    of a git operation, or has ignored files that count (below), unmerged files, a nested repository or submodule, an edit hidden from git, a file changed
    after the issue closed, or a secret, junk or too large file, or could not be checked. The report says which.
  - A merged branch that is kept this way stays under the usual rules: its worktree is asked about, and when nobody can answer (phase 4) it can be removed
    with no copy.

  A scheduled run that passes this flag does all of it too, saves included.
- `--no-questions`: ask nothing. The other flags still do what they say; everything they do not cover is kept: no other branch is deleted, none is pushed, no
  stash is touched, no other worktree is removed, and no PR is opened for the trunk's local commits. Alone it cleans up nothing. A worktree with uncommitted
  files always stays, also on a merged branch, with one exception: `--source github` saves and then removes those of a done branch. The report lists what was
  left out under `## Not asked`.

No flag, and no answer, removes a worktree that a process of this user runs in, such as a server or another session. Ignored files count as changes, bar three
kinds: folders that tools make again, a file the main tree has with the very same content, and the paths the user listed with
`git config --add git-sync.disposable <path>`, from the repo root and once per path. Never set that yourself: suggest it when a worktree stays only for such
files. git-sync stops no process: where one holds a worktree, the report names it, as in `node (pid 41233, 3 days, port 3000)`, and the user decides.

The answered items are missing from `survey.rounds`; `survey.auto` holds their answers and `plan` folds them in by itself, so the answers you pass
hold only what the user chose in the round. `survey.autoModes` says which flags were on (`merged`, `clean`, `source` for `--source github`, and
`noQuestions`). Name them in one line before the decision round.

## Procedure

0. **Preflight.** `node "${CLAUDE_PLUGIN_ROOT}/skills/git-sync/tools/git-sync.mjs" preflight`. It refuses a linked worktree, an operation in progress
   (rebase, merge, cherry-pick, revert, bisect), files with an unresolved conflict (`unmerged-files`), a detached HEAD, a repo without `origin`, one whose
   trunk it cannot tell, and one whose trunk is checked out in another worktree (`trunk-held`). Note `root`,
   `stateDir`, `trunk`, `startBranch`, `downgraded` and `warnings`. A `downgraded` repo (not GitHub, or `git-sync.push=false`) never pushes the
   trunk and never touches a remote branch; say so in one line before going on.

1. **Commit.** `node "${CLAUDE_PLUGIN_ROOT}/skills/git-sync/tools/git-sync.mjs" stage-scan`. It runs `git add -A` and scans what is staged; a secret- or
   junk-shaped hit stops with `secret-or-junk-staged`, whose `detail.hits` name each path and reason (never the secret), secrets first. A junk directory
   such as `node_modules/` is one hit with a `files` count, and past 50 hits `detail.more` counts the rest. The scan runs on a copy of the
   index, so a hit leaves the index as it was, and so does a killed run. Deleting a secret or junk file is no hit.
   Files with an unresolved conflict stop it with `unmerged-files`, the index again as it was. That ends the run: never resolve a conflict or `git add` a
   file yourself.
   Large new files take long to stage: give the call an explicit long tool timeout.
   With `clean: true` there is nothing to commit; go to phase 2. Otherwise write one conventional-commit message (`type(scope): subject`, a short body
   only when the subject cannot carry the why) from its `staged` list and `stat` alone — never read the diff — ending with the session's attribution
   trailer, and commit on the current branch with `git -C <root> commit -F -`, `<root>` spelled out in full and the message on stdin through a
   quoted heredoc (`<<'EOF'`). Never write the message to a file: Claude Code guards `.git/`, so an unattended run cannot.
   No commit is not the end of the run. When the scan stops with `secret-or-junk-staged`, when the commit is refused (a hook, signing), or when the user's
   own instructions forbid committing on this branch, leave the files as they are and go on with phase 2, which then leaves the tree alone. Never retry a
   refused commit with `--no-verify` or any other flag, never commit on another branch instead, and name the refusal, or the
   instruction that forbids it, after the report (phase 8).

2. **Sync the trunk.** `node "${CLAUDE_PLUGIN_ROOT}/skills/git-sync/tools/git-sync.mjs" sync`. It fetches `origin` with `--prune`, checks out the trunk and
   rebases it onto the fetched `origin/<trunk>`; `pulled` counts the commits that arrived and `switchedFrom` names the branch it left. A conflict is aborted in
   full and stops with `rebase-conflict`, `detail.files` listing the paths. A trunk it cannot check out stops with `checkout-failed`,
   and a rebase git refuses to start with `rebase-refused`. A trunk that already holds `origin/<trunk>` is not rebased. A rebase that would lose or undo what a
   merge commit on the trunk holds is taken back and stops with `merge-not-kept`.
   When files are still uncommitted, it only fetches, and the payload has `held` with their `count` and the first `files`: the trunk is neither checked out nor
   rebased. Say in one line that the trunk is not synced and why, run phases 3 and 4, skip phases 5 and 6, and run phases 7 and 8: merged work is
   cleaned up as always, since `apply` never touches the main tree.

3. **Survey.** `node "${CLAUDE_PLUGIN_ROOT}/skills/git-sync/tools/git-sync.mjs" survey`, plus each of `--auto-merged`, `--auto-clean`, `--source github`
   and `--no-questions` that the user invoked `/git-sync` with, as typed (see Options above). Read-only. With many branches, or in a partial clone, it can take minutes: give the
   call an explicit long tool timeout. It classifies every branch into `protected`, `merged`,
   `superseded` (every changed file is on `origin/<trunk>` as the branch has it, or was in one of its commits, but no merge proof),
   `gone-unproven`, `abandoned` or `active`, lists
   stashes and worktrees, and hands back the decision round ready to ask: `rounds` (a list of calls,
   each a list of at most 4 questions), `followups.merged`, and `unattended`, the answers to use when there is no AskUserQuestion or nobody answers it. When
   `remoteKind` is `github` and `gh` is `absent`, open-PR protection was off for this run — no branch with a copy on `origin` is offered for deletion, and in
   a downgraded repo a local branch with an open PR can be offered as merged — so say that in one line right before the decision round, not only at the end.
   A branch with no merge proof whose PR status could not be read (`PR status unknown` in its `reason`) is `protected` and in no question; never
   delete one yourself.
   So is a branch with a copy on `origin` that an open PR uses as its base, since GitHub would close that PR, or for which that could not be read
   (`uses it as its base` in its `reason`; an `active` one stays `active` and can still be pushed). With `gh` absent that is every such branch, merged ones
   included: only branches that are not on `origin` are offered for deletion.
   Likewise when `trunkPrOnlyReason` is `gh-absent` or `gh-failed`: the survey could not read the trunk's rules, so it treats the trunk as PR-only, and
   one line right before the decision round says that and why.
   With `--source github`, `survey.issueDoneSet` holds the branches whose issue is done. They are in no question, whatever their bucket: right before the
   decision round, name every one of them, and say that they go without a question and that the user can still say no. Say too which of them have a worktree
   with uncommitted files (`dirty` above 0 in `survey.worktrees`): those files are saved, then the worktree is removed. Say as well
   which of them are only on `origin` (`local` is null in `survey.branches`).
   When `survey.issueWarnings` is not empty, the issue check was off or some issues got no answer: those branches are not in the set, and the report says so.

4. **Decision round.** With `--no-questions`, never call AskUserQuestion and ask nothing in prose either, before or after the report: `rounds` is empty, so run
   `plan --answers -` with `{}`, also when there is no AskUserQuestion, and go on with phase 5. The rest of this phase is for a run without that flag.
   Ask every call in `survey.rounds`, in order, back to back, with nothing else in between. Pass each call to AskUserQuestion as
   given: each question's `header`, `question`, `multiSelect` and `options` (labels and descriptions) unchanged, and its `id` kept aside to map the
   answer back. Ask `followups.merged` only when the user chose `Let me pick` on the `merged` question, right after the call that held it. Without
   AskUserQuestion, follow the hard rule instead: run `node "${CLAUDE_PLUGIN_ROOT}/skills/git-sync/tools/git-sync.mjs" plan --unattended`, which
   plans `survey.unattended` as it stands, and run every phase after it. Those answers remove merged branches and every worktree on a merged branch,
   dirty ones included, except a worktree used in the last 24 hours, and a dirty one whose branch has no commits of its own yet or whose own work cannot be
   shown to have landed, and keep everything else; with `--source github` they also remove the branches of `survey.issueDoneSet`, with their worktrees and
   their copies on `origin`, and only these worktrees have their uncommitted files saved first. List the questions they left unanswered in prose after the
   report. `apply` still keeps a worktree, picked or not, whose branch's merge is not on origin yet, as after a refused trunk push.

   A call can also come back with no choice in it. Which words it comes back with decides what happens:

   - **Nobody was there**: the result says `Nobody answered this question on the dashboard`, or the call fails with `Stream closed`. Ask no
     further call of this round. When the user answered or skipped no call before it, this is the same as having no AskUserQuestion: run
     `plan --unattended` as above. The result says that nothing was approved, and that holds for every other question; this preset the user approved
     in advance, for exactly this case. When an earlier call was answered or skipped, the user was there: build the answers from what they chose.
   - **The user skipped it**: the result says `The user skipped this question on the dashboard`. They saw it and chose nothing, so everything that
     call offered is kept. Go on with the next call, and never use `plan --unattended` in this run.

   Any other failure or refusal of a call is a skip, never the preset. Say in the report which of the two happened. Otherwise build the answers
   JSON from the chosen labels — branch labels are exact branch names, copied character for character:

   | Question id | Chosen label(s) | Answers JSON |
   | --- | --- | --- |
   | `carry` | `Open a PR` / `Leave on <trunk>` | `"carry": "pr"` / `"carry": "keep"` |
   | `merged` | `Delete all` / `Keep all` / `Let me pick` | `"merged": "all"` / `"merged": "none"` / from the follow-up, below |
   | `merged-pick:<n>` (follow-up) | ticked branch names, across every chunk | `"merged": [names]`; `Keep all` adds nothing, so only it ticked is `[]` |
   | `superseded:<n>` | ticked branch names, across every chunk | `"superseded": [names]`; `Keep all` adds nothing |
   | `asked:<n>` | ticked branch names, across every chunk | `"asked": [names]`; `Keep all` adds nothing |
   | `push:<n>` | ticked branch names, across every chunk | `"push": [names]`; `Push none` adds nothing |
   | `stash:<sha>` | `Branch + push` / `Branch, local` / `Drop` / `Keep stash` | `"stashes": { "<sha>": "branch-push" / "branch-local" / "drop" / "keep" }` |
   | `worktree:<path>` | `Keep` / `Remove` | `"worktrees": { "<path>": "keep" / "remove" }` |

   `<sha>` and `<path>` are the rest of the id after the first `:`. A question left unanswered, or answered with free text that is not one of its
   labels, is left out of the answers: a missing answer means keep. When `rounds` is empty there is nothing to ask; pass `{}`. Then run
   `node "${CLAUDE_PLUGIN_ROOT}/skills/git-sync/tools/git-sync.mjs" plan --answers -` with the JSON on stdin through a quoted heredoc (`<<'EOF'`),
   never a file: Claude Code guards `.git/`, where `<stateDir>` sits. It validates every name against what was offered and writes `plan.json`;
   never write or edit `plan.json` yourself.

   With `--source github`, `plan` adds the branches of `survey.issueDoneSet` by itself, whatever the answers hold, `{}` included. Never write an `issueDone`
   key yourself, and never name one of those branches in another answer. When the user wants to keep one of them, at any point before `apply` has run, never
   go on to `apply` with that plan: run `survey` again without `--source github`, which takes none of them, and do phase 4 again from its answer. There is no
   way to keep only some.

5. **Verify.** `node "${CLAUDE_PLUGIN_ROOT}/skills/git-sync/tools/git-sync.mjs" verify`. It installs dependencies when needed, runs every discovered check
   even after one fails, and reports `status`: `green`, `red` or `unverified` (no checks found). On `red`, read only the last 40 lines of each failing
   check's `log` (a check with a non-zero `exit` or `timedOut`, and `install` when its `exit` is non-zero or it `timedOut`) and quote the cause in one
   or two lines. Never fix checks inside this skill, never re-run them, and carry on: red blocks the trunk push, not the rest.
   The command may take 10 minutes per check, and as long again for an install, with no limit on the whole: run it in the background and wait for it to
   end, or give the call an explicit long tool timeout. If it is cut short all the same, carry on without re-running it: the checks that finished are
   saved, the report lists them, and `push-trunk` answers `verify-unfinished`, or `no-verify` when none had finished.

6. **Push the trunk.** `node "${CLAUDE_PLUGIN_ROOT}/skills/git-sync/tools/git-sync.mjs" push-trunk`. Not pushing is `ok: true` with a `reason`
   (`not-allowed`, `pr-only`, `dirty-tree`, `no-verify`, `stale-verify`, `verify-unfinished`, `red`, `rejected`, `nothing-to-push`). `pr-only` means the trunk
   only accepts pull requests: never offer to push it by other means, since the carry question is the way those commits reach `origin`. `rejected` covers every
   failed push: quote its `detail`. Suggest re-running /git-sync only when `detail` reads as a non-fast-forward (`fetch first`, `non-fast-forward`), which means
   the other machine pushed first; for anything else (auth, a protected branch, a missing `origin/<trunk>`) say what `detail` names instead. Never retry it
   here.

7. **Apply.** `node "${CLAUDE_PLUGIN_ROOT}/skills/git-sync/tools/git-sync.mjs" apply`. It prunes stale worktree metadata, then carries out `plan.json` in a
   fixed order, re-proving each action against the live repo first. Each result is `done`, `skipped` or `failed` with a reason; one refusal never
   stops the rest. Only a git network call that times out does, and only for the network: each push and remote deletion after it is skipped as
   `network-timeout`, while local actions still run. Retry nothing it skipped. One push may wait 5 minutes for the network: give the call an explicit long
   tool timeout. If it is cut short all the same, go on to the report: every action that finished is
   saved. A stash skipped as `secret-or-junk` holds a secret- or junk-shaped file, named in `detail`, and is kept: the user cleans it by hand; never branch or
   push it another way.

8. **Report.** `node "${CLAUDE_PLUGIN_ROOT}/skills/git-sync/tools/git-sync.mjs" report`. Relay its `markdown` as-is: it already words every reason code and
   prints a recovery line for every deleted branch, so never re-derive a reason, a count or a bucket in prose. Keep its `## Warnings` visible — above
   all `gh absent: open-PR protection was off` — and add at most one line of your own: the next step for a stop, a red check or a rejected push,
   or why nothing was committed and what the user does with the files. The payload's `incomplete` is for the routine wrapper; do not relay it.
   Under `## Worktrees`, a saved worktree has its ref and a `git worktree add` command, also when its removal was then skipped or failed. git refuses that
   command while the folder is still there, so never tell the user to run it before the folder is gone. The folders under `## Not worktrees` are only listed:
   never remove one.

## One merged branch, outside a run

`node "${CLAUDE_PLUGIN_ROOT}/skills/git-sync/tools/git-sync.mjs" finish <branch>`, run from the main checkout, removes one merged branch with
its worktrees and its copy on `origin`. Call it only after the user said yes to removing that branch.
The dashboard's `merged-offer.sh` hook asks for that after a session's PR is merged. Run the command it gives as written: it names the `git-sync.mjs` of the
hook's own checkout. It is no phase of a full run and writes no state file, so never run `report` after
it, whatever it answers: relay its `recovery` commands, and when `kept` is not null, say from `kept.detail` why something stayed (a plain sentence, or
git's own message when a step failed; `kept.reason` is its code), and leave that as it is.

## Stops

A stop is `ok: false`. Stop the flow at that phase, run `report` (it opens with `Stopped at <cmd>: <stop>`), relay it, and tell the user what to do.
`secret-or-junk-staged` ends phase 1 only: go on with phase 2 as phase 1 says, and the report opens with `Not committed: secret-or-junk-staged`.
For two others, relay their envelope directly and never run `report`.

- `not-a-repo`: there is no repo and no state dir for `report` to read, so it would stop the same way.
- `linked-worktree`: the refusal writes nothing to the state dir it shares with the main tree, so `report` would show that tree's own run, or nothing.


| Stop | Phase | What the user does |
| --- | --- | --- |
| `not-a-repo` | any | Relay the envelope; do not run `report`. Run from inside a git repo. |
| `linked-worktree` | preflight, apply, finish | Relay the envelope; do not run `report`. Run from the repo's main tree, not a linked worktree. |
| `in-progress-operation` | preflight | Finish or abort the rebase, merge, cherry-pick, revert or bisect named in `detail.marker`. |
| `unmerged-files` | preflight, stage-scan | Resolve the conflict in each file of `detail.files` and run `git add` on it, or undo the operation that conflicted; then start again. After a conflicted `git stash pop` the stash is still there. The index is as it was. `detail.more` is how many files are not listed: say that number too. |
| `detached-head` | preflight | Check out a branch. |
| `no-origin` | preflight and later | Add an `origin` remote; this skill works only against `origin`. |
| `no-trunk` | preflight and later | Set `origin/HEAD` (`git remote set-head origin -a`) or create `main`/`master`. |
| `trunk-held` | preflight | The worktree at `detail.path` has the trunk checked out: switch it to another branch. When `detail.prunable`, its directory is gone or broken: run `git worktree prune` (after `git worktree unlock <path>` if it is locked). |
| `secret-or-junk-staged` | stage-scan | Go on with phase 2; the user then removes, ignores or commits by hand each hit in `detail.hits`. The index is as it was. A hit with `files` is a whole junk directory holding that many files, and `detail.more` is how many hits are not listed: say that number too. |
| `scan-failed` | stage-scan | The scan itself failed, or another git process wrote the index while it ran; stage-scan changed nothing. Report `detail.message`. |
| `fetch-failed` | sync, finish | Nothing was switched. Fix network or auth for `origin`; classifying against a stale origin is unsafe. |
| `no-upstream` | sync | Set the trunk's upstream to `origin/<trunk>`. When there is no `origin/<trunk>` because origin renamed its default branch, `origin/HEAD` still names the old one: run `git remote set-head origin -a`. |
| `checkout-failed` | sync | The trunk could not be checked out, and nothing was switched. `detail.stderr` names the cause: another worktree took the trunk, or an ignored file is in the way and has to be moved. |
| `rebase-conflict` | sync | The rebase was aborted and the tree is clean; resolve `detail.files` by hand. |
| `rebase-refused` | sync | Git refused to start the rebase, or in a partial clone it ran into the network timeout and was undone, so nothing is in progress and the trunk has not moved. `detail.stderr` names the cause: usually a local edit hidden from `git status` by `--skip-worktree` or `--assume-unchanged` (keep a copy of the file, clear the flag, then commit or restore it), or `origin` has no `detail.trunk` branch. When it says `timed out`, fix the network for `origin` and run again. |
| `abort-failed` | sync | The rebase conflicted and could not be aborted, so the repo is still in it: fix what `detail.stderr` names, then run `git rebase --abort`. |
| `merge-not-kept` | sync | A merge commit on the trunk holds changes of its own that the rebase would lose or undo, so the trunk was put back at `detail.before`. The user runs `git merge origin/<detail.trunk>` on the trunk by hand and starts again: the trunk then holds everything from origin and is left alone. With `detail.stderr` the trunk could not be put back: clear what it names and run `git reset --keep <detail.before>` first. |
| `no-survey` | plan | Survey did not complete this run; start again. |
| `bad-answers` | plan | The answers named something the survey did not offer, or have the wrong shape; rebuild them from the table above and re-run `plan`. |
| `no-plan` | apply | Plan did not complete this run; start again. |
| `bad-plan` | apply | plan.json is malformed; start again. |
| `bad-state` | any | A state file in the state dir is unreadable (`detail.file` names it); start again. |

`bad-answers` is the one stop that is your own error rather than the repo's: correct the answers from the labels the user actually chose — never
add a choice they did not make — and run `plan` again, once. Correcting your own mapping is not working around a stop.

## Hard rules

- Never work around a stop.
- The only git command you run yourself is git commit -F -, in phase 1, with the message on stdin.
- Without AskUserQuestion, plan with survey.unattended unchanged, run every phase, and ask the rest in prose after the report.
  With `--no-questions`, phase 4 says what to do instead.
  Every phase means every one this procedure does not skip: a held sync still leaves out phases 5 and 6.
- Never kill a process by pattern.
- **Never push or delete a `refs/git-sync/` ref.** It may hold the only copy of a removed worktree's files; the user decides when it goes.
- **Destructive operations happen only in `apply`, and only for what the user chose.** Deleting a branch, removing a worktree, dropping a stash,
  pushing a branch and moving the trunk's local commits onto a PR branch all go through the plan built from the user's answers — or, with no
  AskUserQuestion or nobody there to answer it (phase 4), from `survey.unattended`, the merged-work cleanup the user approved in advance. A
  `--source github` in the user's own `/git-sync` call is their approval for the branches of `survey.issueDoneSet`, and for nothing beyond them. Nothing else
  is removed on inference.
- **Ask the survey's questions, not your own.** Never add, merge, reword or reorder questions or options: `buildPlan` accepts only what `rounds`
  offered, and the counts in the `merged` question are exactly what `Delete all` does.
