# git-sync `--source github` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/git-sync --source github` deletes a branch and its clean worktrees, without a question, when the GitHub issue the branch is named after is done.

**Architecture:** Being done is a fact of its own beside the bucket. `survey` asks GitHub about the issues in groups and puts the branches that pass in
`issueDoneSet`; `plan` turns that set into actions on the basis `issue-done`; `apply` asks again before the first action on each branch. Everything lives in the
one engine file, next to the pull-request lookup it copies its limits from.

**Tech Stack:** Node ≥ 22.12, ESM, built-ins only, `node --test`, `gh api graphql`.

**Spec:** [docs/superpowers/specs/2026-12-29-git-sync-issue-source-design.md](../specs/2026-12-29-git-sync-issue-source-design.md). "Line 1" to "line 7" below
are the seven lines of its "When it is done".

**This plan gives behaviour, signatures and exact test cases, not literal code.** That is the repo owner's rule and it overrides the writing-plans default of
tests as code. Where the plan and the engine disagree, say so instead of following the plan. Sizes are soft.

## Global Constraints

- Work in this worktree only, on `claude/priceless-moser-a35946`. No push, no PR, no `pnpm plugin:sync`.
- Files under `plugin/skills/git-sync/`: ESM, no dependency, no semicolons, two-space indent, comments that say why and wrap at 160 columns. Comments and
  `references/` cite `design.md` rulings (`R66`), never `docs/superpowers/`.
- Without the flag nothing changes: same questions, same plan, no extra `gh` call, and none of the new keys in the payload.
- `--source` takes one value, `github`. A missing or other value, or the flag on another subcommand, is a usage error: exit 1, `Usage:` first on stderr, nothing
  on stdout.
- Kept reasons, exactly: `issue #N closed less than 24 hours ago` · `issue #N closed, but the branch has a later commit` · `issue #N closed, but the branch is
  older than the issue` · `issue #N closed, but its worktree has uncommitted or ignored files`.
- Warnings, exactly: `issue check was off: origin is not on GitHub` · `issue check was off: gh absent` · `issue check gave no answer for <n> issue(s)`.
- Report line, exactly: `- backlog/864 (issue #864 closed) — local`, and the same with `remote`.
- `remove-worktree` is written only inside `worktreeRemoval` (`test/guards/git-sync-worktree-removal.test.ts`). The line `prs.get(name) ?? prList(repo, name)`
  stays as it is, once, and no loop asks `gh` about one branch (`test/guards/git-sync-bounds.test.ts`).
- Run tests with `node --test plugin/skills/git-sync/test/<file>`. Never through `pnpm`, `pnpm exec` included: it rewrites `pnpm-lock.yaml` on this machine.
  Call `node_modules/.bin/tsx` and `node_modules/.bin/tsc` directly. The machine is slow under load, so put many cases in one world and one `survey` call.
- "The guards" below are `node_modules/.bin/tsx test/run-some.ts test/guards/git-sync-worktree-removal.test.ts test/guards/git-sync-bounds.test.ts`.
- On macOS run the tests with `TMPDIR` set to its real path (`/private/var/…`). With the default symlinked one T4.29 fails on the untouched code too (3 of 3 runs,
  2026-12-29), because git names a worktree's clone by the real path.
- Commit after each task, by path, with the trailer `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Review Focus

1. `--source=github`, typed with an equals sign. The engine drops unknown words after the subcommand, so this would run with no issue check and no hint. It must
   work like the spaced form (IS10).
2. A clock behind GitHub's: `closedAt` lies in the future. The branch is kept as closed less than 24 hours ago (IS6).
3. A worktree whose directory somebody deleted by hand, on a done branch. It holds nothing back and gets no removal action; the branch goes (IS7, IS16).
4. Somebody switched the worktree to a new branch at the same commit between `survey` and `apply`. The worktree stays (IS17).
5. A second run right after the first finds nothing to do and warns about nothing (IS20).

## File Structure

| File | Change | What for |
| --- | --- | --- |
| `plugin/skills/git-sync/tools/git-sync.mjs` | Modify | lookup, flag, survey, plan, apply, report |
| `plugin/skills/git-sync/test/issue.test.mjs` | Create | every new case, IS1 to IS20 |
| `plugin/skills/git-sync/test/world.mjs` | Modify | `ghKnows` answers the issue query; `issueNode` helper |
| `plugin/skills/git-sync/test/skill.test.mjs` | Modify | SKILL.md says what the flag does |
| `plugin/skills/git-sync/SKILL.md` | Modify | the option and every place that says what goes unasked |
| `plugin/skills/git-sync/references/design.md` | Modify | the rule in its sections, and ruling R66 |

---

### Task 1: The issue number and the lookup

**Files:**
- Modify: `plugin/skills/git-sync/tools/git-sync.mjs` (`runGhQuery` :1432, beside `runGhPrGroup` :1460 and `prLists` :1555)
- Modify: `plugin/skills/git-sync/test/world.mjs` (`ghKnows` :198)
- Create: `plugin/skills/git-sync/test/issue.test.mjs`

**Interfaces:**
- Consumes: `ghAnswers(repo)`, `ghTimeouts`, `ghTimeoutMs`, `repo(root, { env })`.
- Produces, engine:
  - `export function issueNumberOf(name: string): number | null`
  - `export function issueLookup(repo, numbers: number[]): Map<number, null | { createdAt: number, closedAt: number }>`. A key that is missing got no answer.
    `null` is an answer that is not an issue closed as completed. An object is one that is, its times in whole epoch seconds.
  - `runGhQuery(repo, args, read, { anyExit = false } = {})`, its result key renamed from `prs` to `answer` here and in its two readers, `prList` and `prLists`,
    since it no longer holds only PRs.
- Produces, `world.mjs`:
  - on the world object, as today, `ghKnows(prs, { graphql = 'ok', prList = 'ok', issues = {}, issueCall = 'ok' } = {})`
  - module export `issueNode({ closedDaysAgo = 3, createdDaysAgo = 60, stateReason = 'COMPLETED' } = {})`: an `Issue` node as GitHub gives it, `state:
    'CLOSED'`, ISO times counted from now.

Behaviour of `issueLookup`:
- Not GitHub: an empty map and no call. Otherwise groups of 50 (`ISSUE_GROUP`), one `gh api graphql` call each, for as long as `ghAnswers(repo)` holds. A group
  that failed is not asked again.
- One aliased field per number, `i0`, `i1`, …: `issueOrPullRequest(number: $n0) { __typename ... on Issue { state stateReason createdAt closedAt } }`. `owner`
  and `name` go as `-F owner={owner} -F name={repo}`, as for the PRs. Each number goes as `-F n0=864` for an `Int!` variable; it comes from `issueNumberOf`, so
  it is digits only and `-F` can do nothing else with it.
- `gh` exits 1 when one number is unknown and still prints the rest, so this call reads stdout whatever the exit code (`anyExit`). A timeout, a missing `gh` and
  output that is not JSON stay what they are for the PR call.
- Per number: a `null` field with an error of type `NOT_FOUND` whose `path` is `["repository", "i<n>"]` is `null`. Any other `null` field is no answer. A PR, an
  open issue, or a `stateReason` other than `COMPLETED` is `null`. A completed issue whose times do not parse is no answer.
- The timeout counter of R47 is shared with the PR lookup; its comments now say so.

Behaviour of the stub: a graphql call with an `n<i>=<number>` argument is the issue query. `issues` maps a number to its node, or to the string `'gap'` for a
`null` field with no error. A number that is not in `issues` is a `null` field with a `NOT_FOUND` error, and then the stub exits 1 after printing, as `gh` does.
`issueCall: 'exit'` prints nothing and exits 1. `prList: 'exit'` makes `gh pr list` fail. Calls are logged as before.

- [ ] **Step 1: Extend the stub, then write the failing tests**
  - IS1 `issueNumberOf`: `backlog/864` 864, `execute/628` 628, `fix/127-probe-wildcard-keys` 127, `864` 864, `864-again` 864, `a/b/12` 12, `x/999999999`
    999999999, `release/2026-12` 2026. `null` for `backlog/0864`, `backlog/0`, `x/1000000000`, `fix/2026-12-01-rerun`, `2026-12-01`, `mongoose-9-upgrade`,
    `864/feature`, `backlog/864x`, `backlog/864_x`, `feat/x`.
  - IS2 one call for a mixed group: 864 completed, 865 open, 866 `NOT_PLANNED`, 867 `DUPLICATE`, 868 `{ __typename: 'PullRequest' }`, 869 unknown, 870 `'gap'`,
    871 completed with `closedAt: 'soon'`. The map has 864 with both times as whole seconds, `null` for 865 to 869, and no key for 870 and 871. One graphql
    call; its argv holds `n0=864` and `owner={owner}`.
  - IS3 51 numbers: two graphql calls, the second with one number, and 51 answers.
  - IS4 `issueCall: 'exit'` with 51 numbers: an empty map and two calls, so nothing was asked again.
  - IS5 nothing starts for a remote that is not GitHub, and after `gh` was found absent. With a `gh` that always hangs and 201 numbers there are 3 calls and an
    empty map (set the timeout the way T6.15 in `pr.test.mjs` does).
- [ ] **Step 2: Run `node --test plugin/skills/git-sync/test/issue.test.mjs`.** Expected: it fails, `issueNumberOf` is not exported.
- [ ] **Step 3: Implement `issueNumberOf`, `runGhIssueGroup` and `issueLookup`.**
- [ ] **Step 4: Run `issue.test.mjs`, `pr.test.mjs` and the guards.** Expected: all pass, the PR lookup unchanged.
- [ ] **Step 5: Commit** `feat(git-sync): look up the issue a branch is named after`.

### Task 2: The flag and the survey

**Files:**
- Modify: `plugin/skills/git-sync/tools/git-sync.mjs` (`USAGE` :44, `branchRecords` :1849, `survey` :2059, `rounds` :2217, `parseArgv` :3630, `main` :3660)
- Test: `plugin/skills/git-sync/test/issue.test.mjs`

**Interfaces:**
- Consumes: `issueNumberOf`, `issueLookup`, `ghKnows`, `issueNode` from Task 1.
- Produces:
  - `modes.source`: absent, or what was typed (`null` when the value is missing). Past `main` it is absent or `'github'`.
  - `export function issueHold(number, closed: { createdAt, closedAt }, tipDates: number[], now: number): string | null`, all times epoch seconds: the kept
    reason of lines 2 and 3, in that order, or `null` when both hold.
  - `branchRecords(repo, worktrees, trunkPrOnly, prUnread = new Set())`: adds to `prUnread` every name whose PR lookup gave no answer. Its records do not
    change.
  - Payload, only with the flag: `issueDoneSet: string[]`, `issueWarnings: string[]`, `autoModes.source: 'github'`, and `issue: { number, done, why }` on every
    record whose name holds a number.

Behaviour:
- `--source github` and `--source=github` are the same. A value that starts with `--` is a missing value, as for `--answers`. `USAGE` lists `[--source github]`,
  and the usage error says `--source belongs to survey and takes one value: github`.
- Asked: each number once, for the records that have a number, exist locally and are not in the bucket `merged`. Every other numbered record gets `{ number,
  done: false, why: null }`.
- A record is done when its issue is an object in the lookup's map, `issueHold` is `null` for the dates of its local and remote tips, its bucket is not
  `protected`, its name is not in `prUnread`, and every worktree on it has `dirty` 0. `issueDoneSet` lists the done names in the order of the records.
- `why`, and the same text after `; ` in `reason`, is set only when the issue is an object, the bucket is not `protected` and one of the four kept reasons
  applies: `issueHold` first, then the dirty worktree. A name in `prUnread` can have one too. Both dates count in a downgraded repo as well.
- Warnings: not GitHub, or `gh` absent, gives that one line whatever the branches are called, with no issue call. `gh` is absent when `ghStatus(repo)` says so,
  which also covers a repo with no branch but the trunk, where nothing has asked `gh` yet. Otherwise n counts the asked numbers with no key in the map; at 0
  there is no line.

- [ ] **Step 1: Write the failing tests**
  - IS6 `issueHold(7, { createdAt: 500000, closedAt: 1000000 }, dates, now)`. With `now` 1086400: dates `[1000000]` and `[500000]` give `null`; `[1000001]` the
    later-commit reason; `[499999]` the older one; `[600000, 1000001]` and `[499999, 1000001]` the later one. With `now` 1086399 and dates `[600000]`: the
    24-hour reason, and the same with `[1000001]`, since it comes first. With `now` 999000, a clock behind GitHub's: the 24-hour reason.
  - IS7 one world, one `survey --source github`. Each branch has one commit of its own 10 days old and `issueNode()` as its issue, unless said otherwise.
    `issueDoneSet` is exactly the first five.

    | Branch | Set-up | Expected |
    | --- | --- | --- |
    | `done/801` | local only | done |
    | `done/802` | clean worktree | done |
    | `done/803` | copy on origin at the same tip | done |
    | `done/804` | tip 45 days old, clean worktree | bucket `abandoned`, done |
    | `done/805` | worktree whose directory was deleted by hand | done |
    | `open/811` | issue open | not done, `why` null |
    | `gone/812` | unknown number | not done, `why` null |
    | `fresh/813` | issue closed 0.5 days ago | the 24-hour reason |
    | `late/814` | tip 1 day old | the later-commit reason |
    | `late/815` | local tip 10 days old, one commit more on origin, 1 day old | the later-commit reason |
    | `early/816` | tip 100 days old | bucket `abandoned`, the older reason |
    | `review/817` | open PR | `protected`, `why` null |
    | `lock/818` | locked clean worktree | `protected`, `why` null |
    | `other/819` | only on origin | not done, `why` null |
    | `landed/820` | fast-forwarded into main and pushed | in `mergedSet`, not done |
    | `new/821` | cut from main, no commit, clean worktree | `unstarted`, not done |
    | `dirty/822` | worktree with only an ignored `.env` (`.git/info/exclude`) | the worktree reason |
    | `twice/823` | a clean and a dirty worktree (`git worktree add -f`) | the worktree reason |
    | `late/801-again` | tip 1 day old | the later-commit reason, for #801 |
    | `plain` | no number | no `issue` key |

    Each kept reason ends `reason` after a `; `. One issue call, with 801 in it once and without 819, 820 and 821. `issueWarnings` is `[]`. In the same world
    `survey` with no flag has no `issueDoneSet`, no `issueWarnings` and no `issue` on any record, its `autoModes` is `{ merged: false, clean: false }`, and it
    makes no issue call.
  - IS8 PR lookups fail (`graphql: 'exit'`, `prList: 'exit'`) and the issue call works: an `active` branch with a done issue is not done and its `reason` ends
    `PR status unknown (gh failed)`.
  - IS9 warnings: a GitLab world, and a world without `gh`, each give their one line and no `gh` call for issues; `issueCall: 'exit'` with four branches over
    three issues gives `issue check gave no answer for 3 issue(s)`; one `'gap'` among them gives `… for 1 issue(s)` while the other branches are done.
  - IS10 usage errors: `survey --source`, `survey --source gitlab`, `survey --source=gitlab`, `survey --source=`, `survey --source --auto-clean`, `plan --source
    github`, `preflight --source=github`. `survey --source=github --auto-clean` exits 0 with `autoModes` `{ merged: false, clean: true, source: 'github' }`.
- [ ] **Step 2: Run `issue.test.mjs`.** Expected: IS6 to IS10 fail.
- [ ] **Step 3: Implement.** Put the check in a function of its own that `survey` calls between `branchRecords` and the payload, so `survey` stays readable.
- [ ] **Step 4: Run `issue.test.mjs`, `survey.test.mjs`, `cli.test.mjs`, `auto.test.mjs`.** Expected: all pass.
- [ ] **Step 5: Commit** `feat(git-sync): survey --source github marks branches whose issue is done`.

### Task 3: The plan

**Files:**
- Modify: `plugin/skills/git-sync/tools/git-sync.mjs` (`offered` :2114, `autoAnswers` :2270, `ANSWER_KEYS` :2322, `buildPlan` :2339)
- Test: `plugin/skills/git-sync/test/issue.test.mjs`

**Interfaces:**
- Consumes: `survey.issueDoneSet`, `rec.issue.number` from Task 2.
- Produces: `survey.auto.issueDone: string[]` (absent when the set is empty or missing), the answer key `issueDone`, and actions with `basis: 'issue-done'` and
  `issue: <number>`. `remove-worktree` also carries `branch: <name>`; `delete-remote` also carries `localTip: <sha>`, the surveyed local tip.

Behaviour: `offered` gets an `issueDone` pool and takes those branches out of `superseded`, `asked` and `push`, and their worktrees out of `worktrees`.
`buildPlan` picks `issueDone` from that pool like any list, emits each branch's worktrees (`holdersOf`, through `worktreeRemoval`) and then its deletions,
straight after the merged ones. A survey without the set plans as before.

- [ ] **Step 1: Write the failing tests**, pure ones on a hand-built survey as in `auto.test.mjs`
  - IS11 all three modes on; the set holds `backlog/864`, `abandoned`, clean worktree, copy on origin, local and remote sha different. `auto` is `{ issueDone:
    ['backlog/864'] }`, there is no question, and `buildPlan(survey, auto)` is exactly three actions: `remove-worktree` (`basis`, `issue: 864`, `branch`,
    `force: false`, `expectDirty: 0`), `delete-remote` (`expectTip` the remote sha, `localTip` the local one) and `delete-local`, each once. The same three for
    `superseded` and for `active` with `unpushed: 'ahead'`. With no copy on origin, `gone-unproven` and `active` with `unpushed: 'local-only'` give two:
    `remove-worktree` and `delete-local`.
  - IS12 `buildPlan` throws `bad-answers`, `why` `issueDone names a branch it was not offered`, for `issueDone: ['feat/x']` outside the set; and `bad-answers`
    for a branch of the set named under `superseded`, `asked` or `push`, or its worktree under `worktrees`.
  - IS13 downgraded: no `delete-remote`, the other two stay.
  - IS14 through the CLI: a merged branch with a done issue, `survey --source github`, then `plan` with `{ "merged": "none" }`: no action on that branch. The
    same survey with `{ "merged": "all" }`: its deletions carry the basis `merged`. In the same world an `abandoned` branch, a local-only one and one with a
    clean worktree, all three with a done issue: no question names them or the worktree, as an option label or a `worktree:` id, while the same `survey` without
    the flag, run last because it overwrites `survey.json`, asks about all three.
- [ ] **Step 2: Run them.** Expected: IS11 to IS13 fail, and IS14 at its questions.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `issue.test.mjs`, `auto.test.mjs`, `plan.test.mjs`, `superseded.test.mjs`, and the guards.** Expected: all pass.
- [ ] **Step 5: Commit** `feat(git-sync): plan the deletion of branches whose issue is done`.

### Task 4: Apply and report

**Files:**
- Modify: `plugin/skills/git-sync/tools/git-sync.mjs` (`DELETE_BASES` :2756, `readPlan` :2762, `removeWorktree` :2861, `deleteRemote` :2908, `deleteLocal`
  :2925, `APPLY_STEPS` :3182, `apply` :3209, `REASON_TEXT` :3254, `buildDeletedAndKept` :3417, `warningLines` :3506)
- Test: `plugin/skills/git-sync/test/issue.test.mjs`

**Interfaces:**
- Consumes: the actions of Task 3, `issueLookup`, `issueHold`, `prList`.
- Produces: the skip reason `issue-not-confirmed`, worded `GitHub did not confirm again that its issue is done and no PR is open`.

Behaviour:
- `readPlan` takes the basis `issue-done` for deletions. On that basis, for deletions and `remove-worktree` alike, `issue` must be a positive integer;
  `delete-remote` needs `localTip` as a full sha; `remove-worktree` needs a non-empty `branch`. Anything else is `bad-plan`.
- Confirming a branch: the issue is an object in a fresh `issueLookup`, `prList(...).state` is `none`, and `issueHold` is `null` for the committer date of the
  commit the action names. The two GitHub answers are kept per branch for the run, no answer included, in the context `apply` passes to its steps, so three
  actions on one branch cost one issue call and one PR call. No PR call when the issue already fails.
- `remove-worktree`: after the checks it has, a tree that is no longer on the action's `branch` is `head-moved`; then the confirmation.
- `delete-remote` on this basis first makes the live checks of `delete-local`, in the same order and with the same reasons: `protected`,
  `checked-out-in-worktree`, `tip-moved` against `localTip`. A local branch that is gone passes. One function serves both, so they cannot drift apart. Then the
  confirmation, then the push with its lease.
- `delete-local`: its live checks, then the confirmation.
- Report: for a branch with `issue.done` in the survey the parentheses hold `issue #N closed` instead of the bucket. Its Kept line keeps the bucket.
  `issueWarnings` go under Warnings.

- [ ] **Step 1: Write the failing tests**, through the CLI
  - IS15 bad plans, one hand-written plan each through `apply --plan`: `delete-local` without `issue`, with `issue: 0`, with `issue: "864"`; `delete-remote`
    without `localTip`; `remove-worktree` without `branch`. Each stops with `bad-plan`, its `why` naming the field, and deletes nothing. The control: the
    `delete-local` with `issue: 864`, in a world where 864 is done, deletes the branch.
  - IS16 `survey --source github`, `plan` with `{}`, `apply`, `report`, on `backlog/864` with a clean worktree and a copy on origin, and `backlog/865` with a
    worktree directory deleted by hand. All results are `done`; both branches, the worktree and the origin copy are gone; `deleted.log` has three lines. During
    `apply` `gh` got two issue calls and two `pr list` calls. The report has `- backlog/864 (issue #864 closed) — remote`, `- backlog/864 (issue #864 closed) —
    local` and the recovery line under each.
  - IS17 one world, one plan, then these changes, then one `apply`. Every branch has a copy on origin.

    | Branch | Changed after `plan` | Expected results |
    | --- | --- | --- |
    | `a/831` | issue reopened | both deletions `issue-not-confirmed` |
    | `a/832` | PR opened | both `issue-not-confirmed` |
    | `a/833` | reopened and closed again an hour ago | both `issue-not-confirmed` |
    | `a/834` | `'gap'` | both `issue-not-confirmed` |
    | `a/835` | one more local commit | both `tip-moved` |
    | `a/836`, clean worktree | a new file in the worktree | `worktree-changed`, then both `checked-out-in-worktree` |
    | `a/837` | checked out in the main tree | both `protected` |
    | `a/838` | b pushed a commit to it | `lease-failed`, local `done` |
    | `a/839` | local branch deleted by hand | remote `done`, local `branch-gone` |
    | `a/840`, clean worktree | `git checkout -b other` in the worktree | `head-moved`, both deletions `done`, the worktree still there on `other` |

    Every copy whose deletion was skipped still exists. The report's Kept line for `a/831` is `- a/831 (active): planned delete skipped: issue-not-confirmed
    (GitHub did not confirm again that its issue is done and no PR is open)`.
  - IS18 `gh` gone between `plan` and `apply`: `issue-not-confirmed`, nothing deleted.
  - IS19 a flagged survey with one `'gap'` issue: the report's Warnings hold `issue check gave no answer for 1 issue(s)`.
- [ ] **Step 2: Run them.** Expected: all fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `issue.test.mjs`, `apply.test.mjs`, `report.test.mjs`, `m5.test.mjs`, `superseded.test.mjs` and the guards.** Expected: all pass.
- [ ] **Step 5: Commit** `feat(git-sync): confirm the issue again before each deletion`.

### Task 5: The procedure, the design and the whole run

**Files:**
- Modify: `plugin/skills/git-sync/SKILL.md` (:8, :35-47, :79-85, :91-98, :200-203)
- Modify: `plugin/skills/git-sync/references/design.md` (§2, §5, §7, §10, §11, §12, §13, and R66 after R65)
- Test: `plugin/skills/git-sync/test/issue.test.mjs`, `plugin/skills/git-sync/test/skill.test.mjs`

What SKILL.md must say, in its own style:
- Description, last sentence: unattended, merged work is cleaned up, and with `--source github` also branches whose GitHub issue is done. At most 1024 bytes in
  all (T14.1).
- Options: three flags. The new entry says which branches (issue number in the name, closed as completed at least 24 hours ago, no commit after the closing),
  that the branch, its clean worktrees and its copy on origin go without a question, that this is no merge proof, so the commits are usually on no other branch
  and git may drop them some weeks later while the report's recovery line works until then, and what always keeps a branch: an open PR, uncommitted or ignored
  files in a worktree, a later commit, no answer from GitHub. `autoModes` names it as `source`. The claim that no flag lowers a safety check stays true: `apply`
  asks GitHub again.
- Step 3: the third flag, passed as typed; `issueDoneSet` holds the branches, and they are in no question.
- Step 4: with the flag, `plan --unattended` and `plan --answers -` also delete `issueDoneSet`; the model never writes the key `issueDone`.
- Hard rule "Destructive operations happen only in `apply`": the user's `--source github` is the approval for that set; nothing else is removed on inference.

What design.md must say: §2's first goal names the exception; §5 the seven lines and the name rule; §7 the answer key, the three action fields and who writes
them; §10 invariants 2 and 3 the confirmation and the live checks before `delete-remote`; §11 the reason `issue-not-confirmed`; §12 the parentheses and the
warnings; §13 one bullet with the cases; R66 (2026-12-29, the user's call) why a fact of its own and not a sixth proof, why 24 hours, why the committer date,
why ignored files count, and the figures of the day: 26 of 66 branches in five repos had a done issue and no merge proof.

- [ ] **Step 1: Write the failing tests**
  - IS20 the nightly run in one world: `preflight`, `stage-scan`, `sync`, `survey --auto-merged --auto-clean --source github`, `plan --unattended`, `verify`,
    `push-trunk`, `apply`, `report`. Branches: one merged; one `active` with a done issue; one `abandoned` with a done issue and a clean worktree; one with a
    done issue and an uncommitted file in its worktree; one `active` with an open issue. The first three and the clean worktree go, the abandoned one's worktree
    by one action only; the last two stay, the file with them. A second run of the same phases plans no action, and its report has no issue warning. The same
    start in a second world with `git config git-sync.push false`: the copies on origin stay, and one branch more, added in this world only, whose copy on
    origin has a later commit than its local tip, is kept whole.
  - T14.18 in `skill.test.mjs`: the Options section names `--source github`; the text says `survey.issueDoneSet`; the hard rule on destructive operations names
    `--source github`.
- [ ] **Step 2: Run both files.** Expected: T14.18 fails. IS20 should pass at once: it is written after the parts, as a check that they work together.
- [ ] **Step 3: Write the docs.** Then read SKILL.md once as a session that has never seen it and does only what it says, and fix each place where that session
  would have to guess.
- [ ] **Step 4: Run the whole suite,** `node --test plugin/skills/git-sync/test/*.test.mjs`, in the background, then the guards, and `node_modules/.bin/tsc
  --noEmit` only if a `.ts` file changed. Expected: all pass. The baseline at `b1bd3b50` had 537 of 538 (2026-12-29), T4.29 the only failure.
- [ ] **Step 5: Try the lookup on real data, read-only:** import `issueLookup` and `repo` in a scratch script and ask for the issue numbers of this repo's own
  branches. Expected: the answers of `gh issue view` for three of them. Do not run `survey` in the real checkout: the state dir belongs to the user's own runs.
- [ ] **Step 6: Commit** `docs(git-sync): describe --source github`.
