# Offer to clean up once a session's PR is merged — design

## Intent

Finished tasks leave a worktree and a branch behind until somebody runs `/git-sync`. The user wants to clean up as we go: when a session's last PR is merged,
that session offers to remove its worktree and branch, and a yes does it.

**Goals:** one offer per merged PR, in the session that opened it, on the user's next message. A yes removes the worktree, the local branch and its copy on
`origin`, if one is left, and nothing else. A session that was started inside that worktree cannot do this while it is open, so it says so once and asks
nothing (§3).

**Non-goals** (the first two are the user's calls):

- **Headless sessions.** Tick, orchestrator and routine runs get no offer. The nightly `/git-sync` cleans up after them, as today.
- **Archiving.** The session and its transcript always stay, because they are used for retrospection. Neither the hook nor the cleanup archives anything.
- **GitLab merge requests.** The dashboard finds PRs through `gh pr create` and reads them with `gh`, so a GitLab repo gets no offer.
- Earlier PRs of the same session. Only the newest one is offered; the nightly run takes the others.

**Anti-goal:** removing work that somebody is still doing, or asking about the same PR twice.

## Approaches considered

- **A hook that makes the session offer. Picked** (the user's call). Small and mostly made of existing parts. The price: the offer waits for the next message.
- **The desktop app's "Auto-archive after PR merge or close".** No code, but it never asks, and it archives the session. Rejected by the user.
- **A scheduled job that cleans up minutes after the merge.** Would cover headless runs too. Dropped with them.
- **A background wait in each session.** Asks at the moment of the merge, but every session with an open PR would show as working and refuse to be archived.

## 1. The hook

`scripts/merged-offer-hook.sh`, linked as `merged-offer.sh`, on `UserPromptSubmit` with a 5 s timeout. It sources `hook-common.sh` and fails open: any error,
missing tool or slow answer prints nothing, and the next message tries again.

It prints the offer when all of these hold:

1. Somebody can answer: not a routine run, no autopilot run in progress, `no_dialog` says the session has a place to type, and it is no
   `claude -p`: neither `CLAUDE_CODE_ENTRYPOINT=sdk-cli`, nor `BM_ORCH_RUN`, nor a session process started with `-p` or `--print`. The last two are needed
   because a `claude -p` started from a desktop session's shell inherits that session's entrypoint.
2. `GET /api/sessions/<id>/pr` (3 s limit) says the newest PR this session created is `merged`.
3. This session was not told about that PR before. A marker per session under `<Claude root>/hooks/.merged-offer/` holds the last PR URL, written
   atomically and before the offer is printed: when it cannot be written, nothing is printed. A prompt that finds its PR in the marker touches the file, and
   markers untouched for 90 days are pruned. The 7 days of `remote-decision-hook.sh` would ask twice about a branch the user kept.
4. The repo of the session's cwd still has a local branch named like the PR's head, and its last commit is not newer than the merge.
5. No worktree of that branch has uncommitted files, and the branch is not the one checked out in the main checkout, which `finish` never touches.
6. `git-sync.mjs` is there: `../plugin/skills/git-sync/tools/git-sync.mjs` from the hook's own real path. That copy is as new as the hook, so it has `finish`;
   the installed plugin is a snapshot and may not.

When 4, 5 or 6 fails, nothing is printed and no marker is written, so the offer can still come later. An open PR costs one local request per message; the server
caches what `gh` said for up to 60 s, and a merged state for good.

The text tells the model to do what the user asked first, then ask one question through AskUserQuestion (in prose when it has no such tool), naming the PR,
branch and worktree path (a branch without a worktree is named alone): **Remove them** or **Keep them**. It carries the whole command, quoted for the shell:
`cd <main checkout> && node <git-sync.mjs> finish <branch>`. The `cd` matters, since a shell left in the worktree counts as a process there. The main checkout is the first entry of `git worktree list`. It must not ask when the user's
message carries on work on that branch; the marker is spent all the same, on purpose, and the nightly run takes the branch. Only a yes to that question
allows the cleanup. No answer, a skip or a no means keep, and the marker keeps the offer from coming back.

## 2. The cleanup

A new git-sync subcommand, `git-sync.mjs finish <branch>`, run from the main checkout. One call, so the model never improvises `branch -D`. It:

- fetches `origin`, then judges that one branch with the merge proofs, protections and worktree checks the survey uses;
- removes its worktrees without `--force`, deletes the local branch, and deletes the copy on `origin` under the rules `apply` already has;
- never checks out, rebases, commits or pushes the trunk, runs no checks, and touches no other branch, worktree or stash;
- writes each deletion to `deleted.log` and prints the same JSON envelope as the other subcommands, with a recovery line, or the reason it kept something.

The yes stands in for the answer in git-sync's own decision round, so a worktree used in the last 24 hours may go. Everything else that keeps a branch there
keeps it here: no merge proof, an open PR on it or based on it, uncommitted files, ignored files that count, or a process running in the worktree.
It must not clear or reuse the state of a full git-sync run in progress on the same repo.

## 3. A session that lives inside the worktree

It cannot remove the folder it runs in: `finish` would find the session's own process there and refuse. So the hook's text has a line for a session that runs
there. Its cwd does not tell: a session started in the main checkout whose shell moved into the worktree runs outside it, and is asked like any other. The hook
reads the working directories of its ancestor processes instead, from the first one that is not a shell upwards (`lsof`, or `/proc`). When one is in the
worktree, or they cannot be read and the session's cwd is there:

- **Entered with EnterWorktree:** ask, and on a yes leave with `ExitWorktree`, `keep`, then run `finish`.
- **Anything else,** a desktop session or a terminal started in the worktree: ask nothing, because a yes could do nothing. Say in one sentence that the PR is
  merged, that the folder stays until the session is closed, and that the nightly run takes it. The branch
  stays with it, because git cannot delete a branch that a worktree has checked out.

**Why the desktop app gets no answer of its own** (probed 2026-12-31, app build of that day). Its change-directory tool does move the CLI process, but the app
starts that process through a helper, `Claude.app/Contents/Helpers/disclaimer`, whose own working directory stays in the old folder for as long as the process
lives, so `finish` still finds a process there. For a session in a worktree the app made itself, the app refuses the move outright.

## 4. Tests and docs

- Hook suite in `test/hooks/`: one case per condition in §1, each with its mirror (printed / not printed), plus the marker: once per PR, again for a new PR.
- git-sync suite: `finish` on a squash-merged branch with a clean worktree; and kept with a reason for each of unmerged, newer commit, dirty, process inside,
  open PR based on it, open PR on it, ignored files that count, and checked out in the main checkout. Also: a worktree used a minute ago goes; the copy on
  `origin` goes, and one already gone is no error; each deletion is in `deleted.log` and has its recovery line; a run from a linked worktree is refused; and the
  state files of a full run are byte-identical afterwards. The trunk, other branches and other worktrees are unchanged after each.
  `pnpm test:skills` must be green.
- `install-hooks.sh`: one link, one entry. The counts go to eight scripts and ten entries wherever they stand: `.claude/CLAUDE.md`,
  `README.md`, `docs/overview.md`, `docs/workflows/remote-answer-setup.md`, `docs/workflows/hooks-setup.md` (also "Three of the seven", "Six of the seven"), the
  headers of `install-hooks.sh` and `hook-common.sh`, and `test/hooks/install-hooks-settings.test.ts`, which asserts them.
- `docs/workflows/hooks-setup.md` and git-sync's `SKILL.md` and `references/design.md` describe the offer and `finish`.

## Calls made here, to correct if wrong

- Sessions spawned from the dashboard count as headless, even when somebody chats with them from the phone.
- A session with several PRs gets the offer for its newest one, although an older one may still be open.
- `finish` is a new subcommand, not a guided run of the full `/git-sync`: the full run also checks out and syncs the trunk in the main checkout, which other
  sessions share.

## Left to the builder

The offer's exact wording, the names of the reason codes, and how `finish` shares code with `survey` and `apply`.
