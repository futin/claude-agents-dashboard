# git-sync `--source github`: clean up branches whose issue is done

Date: 2026-12-29. Status: draft, waiting for approval. Changes `plugin/skills/git-sync/` only.

## Why

The nightly routine runs `/git-sync --auto-merged --auto-clean` over five repos, and branches of finished tasks still pile up. A branch younger than 30 days
with no merge proof is `active`, and an `active` branch is kept without a question. On 2026-12-29 the five repos had 66 local branches besides the trunk. 26 of
them had no merge proof although their issue was closed as completed: 20 `active`, 6 `abandoned`. The usual cause is that the merged PR came from a rebased or
second copy of the branch, so the old copy holds commits that git cannot find on the trunk.

## Goal, non-goals

With `--source github`, a run asks GitHub about the issue a branch is named after. When that issue is done, the run deletes the branch and its clean worktrees
without a question, also at night when nobody is there to answer.

- Not a merge proof. The report never calls such a branch merged, and the `merged` set, `--auto-merged`, `--auto-clean` and `--unattended` keep their meaning.
- No change to a run without the flag: same questions, same plan, no extra `gh` call.
- Never loses uncommitted work.
- Not covered: branches with no issue number in the name (13 `active` ones on 2026-12-29), other trackers, and issues on another repo.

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
`fix/127-probe-wildcard-keys`. A segment that starts with a date (`2026-12-01-rerun`) names no issue. Neither does a number further in (`mongoose-9-upgrade`).

**When it is done.** Every line must hold:

1. The number is an issue, not a PR, and it is closed as completed. Closed as not planned or as a duplicate does not count.
2. It was closed at least 24 hours ago, so a session that is still finishing up keeps its worktree.
3. The newest commit on the branch, local or remote, was made after the issue was created and before it was closed. This catches follow-up work, and a number
   that matches an issue by accident.
4. The branch is not `protected`, and GitHub answered whether it has an open PR.
5. The branch exists locally. A remote-only branch is presumed to be the other machine's.
6. Every worktree that holds it is clean by the engine's own count, which includes ignored files such as `.env`.

A branch that fails a line keeps its bucket and is treated as today. Its line in the report adds the reason: `issue #291 closed, but the branch has a later
commit`. A dirty worktree is still asked about. Once the user removes it, the next run takes the branch.

**What is deleted.** The clean worktrees, the local branch, and its copy on `origin` when there is one (5 of the 26 had one). In a downgraded repo the copy on
`origin` stays, as always.

**Lookup.** One `gh api graphql` call per 50 issues, with the timeout and the three-timeouts limit the PR lookup has. One unknown number makes `gh` exit 1 for
the whole group, so a failed group is asked issue by issue. No answer means not done. When GitHub cannot be asked at all (`gh` absent or failing, or the remote
is not GitHub), the run goes on as if the flag were not there and the report warns `issue check was off: <why>`.

**Survey and plan.** A branch record gets `issue: { number, done, why }`, and the payload gets `issueDoneSet`, built like `mergedSet`. A branch in it is in no
question: not superseded, abandoned, push or worktree. `survey.auto.issueDone` names the set and `plan` folds it in, so the model never writes that key;
`buildPlan` refuses a name outside the set. A branch already in `mergedSet` stays there; a merged one that R50 keeps out of it, because a worktree holds it, can
be in this set. The actions carry `basis: 'issue-done'` and the issue number, and the worktree action is written by `worktreeRemoval`, the only place allowed to
(#1001).

**Apply.** Before the first action on a branch, `apply` asks GitHub again about the issue and the open PR, and keeps that answer for the branch's other actions.
If line 1, 3 or 4 no longer holds or there is no answer, the action is skipped as `issue-not-confirmed`. The checks on the tip, HEAD, dirty count and remote
lease stay as they are. If one of the branch's worktrees was not removed, both its deletions are skipped as `worktree-kept`: without a merge proof, the remote
copy must not go while somebody still works on the local one.

**Report and recovery.** A deleted branch reads `backlog/864 (issue #864 closed)` with the usual recovery line, and goes into `deleted.log`. The commits are on
no other branch, so git may drop them some weeks later; SKILL.md says so.

## Testing

Tests go beside the existing ones, with the `gh` stub of `test/world.mjs` taught to answer the issue query. Each line of "When it is done" gets a branch that
fails only that line and is kept. Also: the name rule on the names above; one full run through the CLI with all three flags and `plan --unattended`, as the
nightly routine does it; an issue reopened, a PR opened and a commit added between `survey` and `apply`; a worktree that turns dirty in between, with its remote
copy kept; an unknown number in a group of good ones; `gh` absent and failing; and a run without the flag that makes no issue call and gives the same payload as
before. `pnpm test:skills` must be green.

A dry run of these rules over the surveys saved on 2026-12-29 would have deleted 16 of the 31 branches with an issue number that were not already in the merged
set. 14 were held back by a dirty worktree and one by a commit made after the closing.

## Docs and rollout

`references/design.md` gets the rule in §5, §7 and §10 and a new ruling, R66. After the merge the plugin needs `pnpm plugin:sync`, and the nightly routine
(`~/.claude/routines/jobs/daily-git-sync.md`) needs `--source github` added to its command. That file is outside the repo and is changed only when the user says
so.

## Left to the builder

Function names, the wording of the report reasons beyond the ones quoted, and how the grouped lookup shares code with the PR one.
