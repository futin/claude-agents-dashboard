# Merged cleanup offer — implementation plan

**Goal:** a session whose newest PR is merged offers once to remove that PR's worktree and branch, and one git-sync call does it.

**Spec:** [2026-12-31-merged-cleanup-offer-design.md](../specs/2026-12-31-merged-cleanup-offer-design.md). It decides on any conflict with this plan.

**Conventions.** This plan states behaviour, signatures and exact test cases, never literal code, test assertions included (this overrides `writing-plans`). The
implementer may disagree with a detail and says so in the commit body. Size budgets are soft. New prose and comments wrap at 160 columns; comments say why only.
No push, no PR, no `pnpm hooks:install`, no plugin reinstall. Commit by path (`git commit -- <paths>`), on `feat/merged-cleanup-offer` only.

**Tasks 1 and 2 share no file and may run at the same time.** Task 3 needs both.

## Task 1 — `git-sync.mjs finish <branch>`

Files:
- Modify `plugin/skills/git-sync/tools/git-sync.mjs`
- Create `plugin/skills/git-sync/test/finish.test.mjs` (helpers from `test/world.mjs`)
- Modify `plugin/skills/git-sync/test/cli.test.mjs`: where it pins the command list or usage text, and T1.9 (one state file per subcommand), which exempts `finish`
  as it exempts `report`
- Modify `plugin/skills/git-sync/SKILL.md`: the literal call `git-sync.mjs finish <branch>`, which `skill.test.mjs` T14.2 demands of every subcommand, with one or
  two sentences: a one-branch call after a yes, not a phase of a full run

Behaviour:
- `finish` joins `SUBCOMMANDS` and `USAGE`. It takes exactly one positional, the branch; none, or a second one, is a usage error (exit 1). The flags of the other
  subcommands stay refused with it, `--cwd` works.
- Stops, each exit 2 with `ok: false`: `linked-worktree` when run from a linked worktree; `fetch-failed` as `sync` words it; the `repo()` stops unchanged.
- It fetches as `sync` does (`fetch --prune origin`, same mutation-safe config and network timeout), then reads worktrees and branch records with the functions
  `survey` uses, narrowed to the one branch so that a repo with many branches costs no `gh` call for the others. Narrowing must not change the branch's verdict.
- It goes ahead only for bucket `merged` with every worktree of the branch clean (`dirty === 0`), not locked, not mid-operation and with no process in it. An
  unstarted branch in a worktree needs `empty`, as in `mergedSet`. A worktree used in the last 24 hours is no hindrance.
- Then it runs the `remove-worktree`, `delete-remote` and `delete-local` steps `apply` has, basis `merged`, in `ACTION_RANK` order, with `expectTip` and proof from
  the record. Share that code with `apply`; do not copy it. Nothing is forced. When a worktree removal did not run, neither deletion runs.
- It runs no `worktree prune`, since that would touch other worktrees. A registration of this branch whose directory is gone (`prunable`) is
  removed by `finish` itself and counts as a removal that ran; the shared step would skip it as `worktree-gone`, and `localHeld` would then hold the branch.
- Payload: `{ branch, trunk, finished, kept, results, recovery, warnings }`. `finished` is true when the local branch is gone and nothing of it was skipped or
  failed. `kept` is null, or `{ reason, detail }` with `reason` one of `no-such-branch`, `not-merged`, `protected`, `worktree-dirty`, `worktree-in-use`,
  `worktree-locked`, `may-hold-commits`, or the reason code of the step that was skipped; `detail` is the record's own sentence. `recovery` is a list of
  the commands `report` prints: `git branch <name> <sha>` for the local branch, `git push origin <sha>:refs/heads/<name>` for the copy on `origin`. A kept branch is `ok: true`, exit 0: keeping is an answer, not an error.
- An absent branch that still has a copy on `origin` is `no-such-branch` and the copy stays; the hook never offers that case.
- State: the only file it writes is `deleted.log` (append). `emit` mirrors nothing for `finish`, `markIncomplete` ignores it, and `report` does not list it as a
  phase. The engine-failure path writes neither `finish.json` nor the incomplete line for it. A full run's state files stay byte-identical, an `apply.json` in
  progress included.

Tests, each through the CLI on a real repo from `world.mjs`. Every case that ends in a payload or a stop also runs one shared assertion: the trunk's sha, the main
checkout's HEAD and status, a second merged branch with its worktree and its copy on `origin`, and a stash are unchanged.
1. Squash-merged, clean worktree, copy on origin → worktree directory, local branch and origin copy gone; `finished: true`; two `deleted.log` lines; two recovery facts.
2. The same with the origin copy already deleted → `finished: true`, one `deleted.log` line.
3. No worktree at all → branch gone, `finished: true`.
4. Three branches, `finish` one → the recorded `gh` calls name none of the other two, and the record it judged equals the one `survey` gives for that branch.
5. Kept, nothing deleted, `ok: true`, `finished: false`, and this `kept.reason`:

   | Case | Reason |
   |---|---|
   | unmerged; one local commit newer than the merge | `not-merged` |
   | `origin`'s copy got a commit from elsewhere after this clone's last fetch | `not-merged`, or the reason the survey's record leads to; nothing is deleted |
   | uncommitted change; untracked file; ignored `.env` that differs from the main checkout's | `worktree-dirty` |
   | process inside (as `processes.test.mjs` makes one) | `worktree-in-use` |
   | locked worktree | `worktree-locked` |
   | mid-rebase in the worktree; open PR on it; open PR based on it; checked out in the main checkout; the trunk itself | `protected` |
   | fresh branch without work of its own whose reflog names a commit found nowhere else | `may-hold-commits` |
   | no such branch | `no-such-branch` |

6. An ignored `node_modules` alone does not keep it (mirror of the `.env` case).
7. A worktree used a minute ago goes.
8. A worktree whose directory was deleted by hand: the registration and the branch go; another branch's stale registration stays.
9. State files of a full run placed before the call are byte-identical after a success, a kept, a stop and a crash, and no
   `finish.json` appears. With `ROUTINE_INCOMPLETE_FILE` set, that file is not written in any of the four.
10. From a linked worktree → `linked-worktree`, nothing changed. Failing fetch → `fetch-failed`, nothing changed.
11. Usage: no branch, two branches, `--plan x` → exit 1.

## Task 2 — the hook

Files:
- Create `scripts/merged-offer-hook.sh` (executable; model: `scripts/remote-decision-hook.sh`)
- Create `test/hooks/merged-offer.test.ts` (model: `test/hooks/remote-decision-once.test.ts`; `test/run-all.ts` finds it by itself)
- Modify `scripts/install-hooks.sh` (`LINKS` row `merged-offer-hook.sh|merged-offer.sh`, `ENTRIES` row `UserPromptSubmit||merged-offer.sh|5`, its header counts),
  `scripts/hook-common.sh` (header: seven hooks), `test/hooks/install-hooks-settings.test.ts` (counts and names),
  and the hook lists in `test/hooks/hook-common.test.ts` and `test/hooks/hooks-routine-marker.test.ts` (a row for `merged-offer-hook.sh` in each)

Behaviour: spec §1 and §3. Order the checks from cheap to dear: environment and `sdk-cli`, autopilot, `no_dialog`, the PR request, the marker, git, processes.
- Input: `session_id` and `cwd` from the prompt JSON. A session id that is no plain token exits silently.
- Request: `dash_curl -sf -m 3 "$DASH/api/sessions/<id>/pr"`; used: `.pr.url`, `.pr.number`, `.pr.live.state`, `.pr.live.head`, `.pr.live.endedAt` (ISO). Any missing
  one prints nothing. `endedAt` must parse on macOS and Linux; compare in epoch seconds; a commit in the same second as the merge is not newer.
- The dirty check is `git status --porcelain` with untracked files, without taking the index lock. Ignored files are `finish`'s business.
- Marker: spec §1.3. Written to a temporary name and moved into place before anything is printed.
- Main checkout: first `worktree` entry of `git worktree list --porcelain`. Paths may hold spaces. Branch and paths are quoted so that a branch named
  `feat/$(touch${IFS}x)` runs nothing when the printed command is pasted into a shell.
- Output is plain text on stdout, which UserPromptSubmit adds to the context, as `remote-decision-hook.sh` prints its banner. Two texts: asked, and running
  inside the worktree (spec §3). Both say: do the user's request first; a no, a skip or silence means keep; never archive the session. Under 1200 characters.
- Always exits 0.

Tests, with a stub dashboard, a real git repo with a linked worktree and a temporary Claude root, each condition with its mirror. The base case runs with
`CLAUDE_CODE_ENTRYPOINT=claude-desktop`, since a test has no TTY and `no_dialog` would keep it silent:
1. All conditions hold → the text names PR URL, branch, worktree path, both options and the exact command; the marker holds the URL.
2. Not printed, and no marker: routine marker set; autopilot `running`; entrypoint `sdk-cli` with `CLAUDE_DASHBOARD_HANDOVER` set to the session id, so that
   `no_dialog` alone would let it through; no dialog; PR open; PR closed without a merge; `pr: null`;
   `live: null`; server down; answer slower than 3 s; bad JSON; branch absent; commit one second newer than the merge; dirty worktree; untracked file in it; branch
   checked out in the main checkout; `git-sync.mjs` missing beside the hook's real path; cwd no git repo; session id `../x`.
3. Mirrors that print: autopilot `done`; entrypoint `claude-desktop`; commit in the second of the merge; a branch without a worktree (the text names no path); hook
   reached through a symlink.
4. Marker: same PR on the next prompt → silent, mtime renewed; a new PR URL → printed again; marker dir not writable → silent; a 91-day-old marker of another
   session is pruned, an 89-day-old one stays.
5. Dirty first, then clean on the next prompt → printed then.
6. Running inside: an ancestor process that is no shell with its cwd in the worktree → the text says the folder stays and names `ExitWorktree`; the same session cwd
   with that ancestor in the main checkout → the plain question.
7. Quoting: a branch `feat/$(touch${IFS}x)` and a repo path with a space → the command, run in a shell with a stub `node`, passes them whole and creates no `x`.
8. Installer: eight links, ten entries, and `--uninstall` takes them all out again.

## Task 3 — docs and verification

Files: Modify `.claude/CLAUDE.md`, `README.md`, `docs/overview.md`, `docs/workflows/remote-answer-setup.md`, `docs/workflows/hooks-setup.md`,
`plugin/skills/git-sync/references/design.md`, and `plugin/skills/git-sync/SKILL.md` where Task 1's lines need the offer's context.
- Counts: eight scripts, ten entries, seven hooks that source `hook-common.sh`. hooks-setup.md: "Four of the eight" step aside for autopilot, "Seven of the eight" exit
  in a routine run. It also gets a short section on the offer: when it appears, once per PR, the marker's place, how to switch it off.
- SKILL.md names `finish` as the one-branch call that is not a phase of a full run. design.md gives its rules and why it writes no state. Neither doc, nor any code
  comment, cites `docs/superpowers/`.
- Verify: `pnpm typecheck`; every suite in `test/hooks/`; `test/guards/plugin-manifest.test.ts` and every guard that reads the changed files; `pnpm test:skills`.
- One dry end-to-end check: the real hook against the live dashboard with a real merged PR's session id and a temporary Claude root, read-only.

## Review focus

- `finish` deletes something `apply` would have kept, or passes a check on a stale read.
- `finish` disturbs a full run's state.
- The hook prints twice for one PR, or spends the marker without printing.
- Shell injection through a branch name or path.
