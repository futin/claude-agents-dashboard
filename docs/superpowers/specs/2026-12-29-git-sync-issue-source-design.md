# git-sync `--source github`: clean up branches whose issue is done

Date: 2026-12-29. Status: draft, waiting for approval. Changes `plugin/skills/git-sync/` only.

## Why

The nightly routine runs `/git-sync --auto-merged --auto-clean` over five repos, and branches of finished tasks still pile up. A branch with no merge proof
whose tip is younger than `git-sync.staleDays` (30) is `active`, and an `active` branch is kept without a question. On 2026-12-29 the five repos had 66 local
branches besides the trunk. 26 of them had no merge proof although their issue was closed as completed: 20 `active`, 6 `abandoned`. The usual cause is that the
merged PR came from a rebased or second copy of the branch, so the old copy holds commits that git cannot find on the trunk.

## Goal, non-goals

With `--source github`, a run asks GitHub about the issue a branch is named after. When that issue is done, the run deletes the branch and its clean worktrees
without a question, also at night when nobody is there to answer.

- Not a merge proof. The report never calls such a branch merged, and the `merged` set, `--auto-merged`, `--auto-clean` and `--unattended` keep their meaning.
- No change to a run without the flag: same questions, same plan, no extra `gh` call.
- Never loses uncommitted work.
- Not covered: branches with no issue number in the name (13 `active` ones on 2026-12-29), other trackers, and issues on another repo than the one `gh` picks
  for the PR lookup.

## Approaches

| Approach | Trade-off |
| --- | --- |
| **A. A fact of its own beside the bucket (chosen)** | `survey` marks the branch, `plan` adds the deletions, `apply` checks again. Touches every phase, but each safety check that exists is reused and the report can say why. |
| B. A sixth merge proof | Least code. The report would call unlanded work merged, and an unattended run removes dirty worktrees of merged branches, so uncommitted work could be lost. |
| C. A separate cleanup subcommand | Leaves the current flow alone, but needs a second copy of the tip, worktree, open-PR and logging rules, which then drift apart. |

The user decided that both the branch and the worktree go without a question. A is the author's pick, stated in the conversation.

## Behaviour

**The flag.** `survey --source github`. `github` is the only value; a missing or other value, or the flag on another subcommand, is a usage error (exit 1).
SKILL.md lists it as the third option, passed to `survey` as typed, and it combines freely with the other two.

**Which issue.** The last `/` segment of the branch name must be a number, alone or followed by `-`: `backlog/864`, `execute/628`,
`fix/127-probe-wildcard-keys`. A name with no `/` is its own last segment. The number has no leading zero and at most nine digits, so a timestamp names no
issue. A segment that starts with the shape `YYYY-MM-DD` (`2026-12-01-rerun`) names none either, and neither does a number further in (`mongoose-9-upgrade`).
`release/2026-12` does name issue 2026: line 3 below guards that one. Two branches may name one issue: it is asked once, and each branch is judged by itself.

**When it is done.** Every line must hold:

1. The number is an issue, not a PR, and it is closed as completed. Closed as not planned or as a duplicate does not count.
2. It was closed at least 24 hours ago, so a session that is still finishing up keeps its worktree.
3. The committer date of each present tip, local and remote, lies between the issue's creation and its closing, both ends included. This catches follow-up work,
   and a number that matches an issue by accident. The author date would not do: an amend and a rebase keep it.
4. The branch is not `protected`, and GitHub answered whether it has an open PR.
5. The branch exists locally. A remote-only branch is presumed to be the other machine's.
6. Its bucket is not `merged`. Those branches have their own question and `--auto-merged`, and a user who answers `Keep all` there keeps them. This also leaves
   out an `unstarted` branch (R50): line 3 says nothing about a tip that may be a trunk commit, and a session may have just made its worktree.
7. Every worktree that holds it is clean by the engine's own count, which includes ignored files such as `.env`.

A branch that fails a line keeps its bucket and is treated as today. When its issue is closed as completed, its record's `reason` gets the first of these that
applies, after a `; `: `issue #N closed less than 24 hours ago`, `issue #N closed, but the branch has a later commit`, `issue #N closed, but the branch is older
than the issue`, `issue #N closed, but its worktree has uncommitted or ignored files`. A `protected` or `merged` branch gets none of them. A dirty
worktree is still asked about. Once the user removes it, the next run takes the branch.

**What is deleted.** The clean worktrees, the local branch, and its copy on `origin` when there is one (5 of the 26 had one). In a downgraded repo the copy on
`origin` stays, as always, and line 3 still judges it: a later commit there means the work goes on.

**Lookup.** One `gh api graphql` call per 50 issues, with the timeout and the three-timeouts limit the PR lookup has. It asks `issueOrPullRequest`, so a PR's
number is an answer and not an error. For an unknown number `gh` exits 1 but still prints the other answers, so stdout is read whatever the exit code: a `null`
with a `NOT_FOUND` error for its own path is "no such issue", and any other gap is no answer. No answer means not done; a failed group is not asked again in
this survey. The report warns in three cases:

- the remote is not GitHub: `issue check was off: origin is not on GitHub`, and no call is made;
- `gh` is absent: `issue check was off: gh absent`;
- `gh` gave no answer for n of the issues, whatever the cause: `issue check gave no answer for <n> issue(s)`. The branches of the other issues go on as usual.

**Survey and plan.** A branch record whose name holds a number gets `issue: { number, done, why }`, where `why` is `null` or the kept reason above. The payload
gets `issueDoneSet`, built like `mergedSet`, and the lookup's warnings for `report`. Without the flag none of these keys is there. A branch in the set is in no
question: not superseded, abandoned, gone-unproven, push or worktree. It and its worktrees leave those pools before `autoAnswers` and `unattended` are built, so
`--auto-clean` never names them a second time. `survey.auto.issueDone` names the set and `plan` folds it in, so the model never writes that key; `buildPlan`
refuses a name outside the set. The set and `mergedSet` share no branch (line 6), so a branch has one basis. The actions carry `basis: 'issue-done'` and the
issue number, and the worktree action is written by `worktreeRemoval`, the only place allowed to (#1001).

**Apply.** Before the first action on a branch, `apply` asks GitHub again about the issue and the open PR, and keeps the outcome, no answer included, for the
branch's other actions. If one of lines 1 to 3 no longer holds, a PR is open or there is no answer, the action is skipped as `issue-not-confirmed`. The checks
on the tip, HEAD, dirty count and remote lease stay as they are. Without a merge proof the copy on `origin` must not go while somebody still works on the local
one, so on this basis `delete-remote` first makes the live checks of `delete-local`, with the same reasons: `protected` when the main tree has the branch
checked out, `checked-out-in-worktree` when a worktree holds it at that moment, and `tip-moved` when the local tip is not the surveyed one, which the action
carries for this. A local branch that is already gone stops nothing.

**Report and recovery.** The basis fills the parentheses in place of the bucket: `- backlog/864 (issue #864 closed) — local`, and the same with `remote`, each
with its usual recovery line and its line in `deleted.log`. A branch whose deletion was skipped is listed under Kept with its bucket, as today. The commits are
usually on no other branch, so git may drop them some weeks later; SKILL.md says so.

## Testing

Tests go beside the existing ones, with the `gh` stub of `test/world.mjs` taught to answer the issue query. Each line of "When it is done" gets a branch that
fails only that line and is kept. Also: the name rule on the names above; one full run through the CLI with all three flags and `plan --unattended`, as the
nightly routine does it; an issue reopened, a PR opened and a commit added between `survey` and `apply`; a worktree that turns dirty in between, with its remote
copy kept; an unknown number in a group of good ones; `gh` absent and failing; a remote that is not GitHub; a downgraded GitHub repo, whose copy on `origin`
stays; an unstarted branch; a merged branch with a done issue under `--source github` alone, kept when `merged` is answered `none`; 51 issues in two calls; an
abandoned branch with a clean worktree under all three flags, removed once; and a run without the flag that makes no issue call and gives the same payload as
before. `pnpm test:skills` must be green.

A dry run of these rules over the surveys saved on 2026-12-29 would have deleted 15 of 29 branches: the 26 above, and three that were removed by hand before
they were counted. 13 were held back by a dirty worktree and one by a commit made after the closing.

## Docs and rollout

SKILL.md changes wherever it says what is deleted unasked: the description's last sentence, Options (two flags, `autoModes`), step 3's flag list, the answers of
step 4 and the hard rule that ends "nothing is removed on inference". `references/design.md` gets the rule in §2 (the first goal), §5, §7, §10, §11 (the new
reason), §12 and §13, and a new ruling, R66. The engine's `USAGE` lists the flag. After the merge the plugin needs `pnpm plugin:sync`, and the nightly routine
(`~/.claude/routines/jobs/daily-git-sync.md`) needs `--source github` added to its command. That file is outside the repo and is changed only when the user says
so.

## Left to the builder

Function names, the wording of the report reasons beyond the ones quoted, and how the grouped lookup shares code with the PR one.
