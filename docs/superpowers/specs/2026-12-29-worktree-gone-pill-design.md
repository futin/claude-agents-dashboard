# A pill for a session whose folder is gone

**Status:** variant A picked by the user on 2026-12-29, off [the mockups](2026-12-29-worktree-gone-pill-mockups.html). Size: a small change.

## Why

A session's transcript outlives its worktree. Resuming it needs the folder, and today only `POST /api/spawn` knows the folder is gone: the drawer offers the composer,
the user types a reply, and the refusal (`FOLDER_GONE`) comes after the send. The user wants to see beforehand that the session is no longer resumable.

## Goals, non-goals

- The list and the chat drawer say it before anyone types.
- The mark and the refusal never disagree: both ask one function about one path.
- Not in scope: recreating a worktree, hiding or sorting such rows, and any change to the refusal itself.
- Failure would be a mark on a session that can be resumed, or a typed reply lost when the composer goes away.

## Approaches

| Variant | Trade-off |
| --- | --- |
| **A. A grey pill in the surface pill's place (picked)** | Quiet, since a removed worktree is normal after a merge. It keeps the state column true. |
| B. The state column says "can't resume", row dimmed | Easier to spot, but hides whether the last turn finished, and the phone list has no state column. |
| C. A plus "Restore worktree" | The branch may be deleted, uncommitted work is lost either way, and the server would start changing repos. |

## Behaviour

**Field.** `Session.folderGone?: { path: string; worktree: boolean }`, present or absent, never null, like `processLive`.
- `path` is the transcript's newest cwd (`parsed.cwd`), the one the resume runs in and `folderRefusal` checks. It is not `projectPath`, the launch cwd: a session can
  start in the repo, move into a worktree and lose only that.
- The is-it-a-folder check is one shared function, used by the scan and by `folderRefusal`. `resume-target.ts` imports `scan.ts`, so the function lives in a third module.
- `worktree` is true when `path` lies inside a folder named `worktrees` or `.worktrees` (the path rule of `unlistedReason`, `server/lib/management.ts`), or when
  `path` is `projectPath` or below it and the row's `repo` is not null. So a cwd below a gone worktree's root still reads as a worktree. A worktree elsewhere that the
  session was not launched in reads as a plain folder, and so does a subfolder removed from a worktree that still stands (added after the final review).
- Absent for a session with no cwd.
- The folder coming back clears the field on the next poll: the answer is not cached. A folder on a drive that does not answer in time gets no mark (added after the final review).

**Pill.** `worktree gone` or `folder gone`, class `ag-pill surface gone`, ink `--ink2` on `--strip-hi`.
- Tooltip, both labels: "The session’s folder can’t be found on this machine, so it can’t be resumed here. You can still read the conversation."
- In a list it wins over `dashboard`, `hand-over failed` and the silence of a `local` or `desktopOwned` row. A `cloud` row keeps its own pill whatever the field says:
  nothing produces `cloud` yet, and such a folder would never have been on this machine.
- The pill carries its own class, and the render sites print that in place of `s.surface`, so a gone `dashboard` row does not keep the magenta ink.
- It shows in every list layout, the Triage queue row and the Split list row included: they draw no surface pill today and gain only this one.
- The drawer's head shows it, a new place for a pill. The facts column's "Surface" row keeps the surface's name, with the tooltip above.

**Drawer.** `resumeEligible` is false with the field set, so the composer goes, and `continueOffer` is null, because the server refuses that resume and that copy too.
In their place stands a note, on any surface but `cloud` and also when `desktopOwned` or `processLive`, once the turn is over, nothing is held and there is no `stopState`:
- Badge: the pill's label. Hint: "this session can’t be resumed here". Body: "Its folder **`<path>`** can’t be found. You can still read the conversation."
- `<path>` starts at `.claude/worktrees/` or `.worktrees/` when the path has one, else it is the whole absolute path.
- `stillRunningNote` is false with the field set: its text promises a resume once the process exits.
- "Open in desktop app" stays as it is: a hand-over needs no folder, and the server allows it.
- Text already typed shows in the existing `UnsentNote` (`strandedFollowUp`), so it can be copied.

**Difference from the mockup:** the hint adds "here", because the desktop hand-over may still go on with the session.

**Race.** A folder removed between two polls still meets the server's refusal, worded as today.

## Left to the builder

The shared module's name, the note's component, and how the path wraps on a phone (it must not widen the drawer).

## Tests and docs

- Scan: gone worktree, gone plain folder, present folder, launch folder present with the newest cwd gone, a file at the path, no cwd, folder coming
  back, a cwd below a worktree's root, a gone worktree outside the known layouts.
- Client: the pill's precedence (`cloud` on a hand-built row) and class, `resumeEligible`, `stillRunningNote`, `continueOffer`, the shortened path, when the note shows, the drawer without a composer and with typed text kept, the Triage row.
- `test/guards/pin-listed.test.ts` lists every file that may say a folder is gone: add the client file, with its check named.
- Docs: `session-scan.md`, `session-surfaces.md`, `sessions.md`, `spawn-resume.md`.
- Last step: `/ui-verify` against the mockups, at desktop and phone width, light and dark.
