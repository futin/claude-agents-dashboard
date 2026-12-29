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
- `worktree` is `repoNameFor(path) !== null`. A worktree outside the two known layouts reads as a plain folder after a server restart, as its repo name does today.
- Absent for a session with no cwd, and for a `cloud` one, whose folder was never on this machine.
- The folder coming back clears the field on the next poll: the answer is not cached.

**Pill** (`surfacePill`). `worktree gone` or `folder gone`, class `ag-pill surface gone`, ink `--ink2` on `--strip-hi`. It wins over `dashboard`, `hand-over failed` and
the silence of a `local` or `desktopOwned` row. `cloud` keeps its own. It shows in every list layout, the Triage queue row included, which draws no surface pill today
and gains only this one. The drawer shows it in the head, and in the facts column where the surface pill already stands.

**Drawer.** `resumeEligible` is false with the field set, so the composer goes, and `continueOffer` is null, because the server refuses that resume and that copy too.
In their place, once the turn is over and nothing is held, no `stopState` and no `processLive`: the badge (the pill's words), "this session can't be resumed here", and
"Its folder `<path>` was removed. You can still read the conversation."
- The note shows for terminal and desktop sessions as well.
- "Open in desktop app" stays as it is: a hand-over needs no folder, and the server allows it.
- Text already typed shows in the existing `UnsentNote` (`strandedFollowUp`), so it can be copied.

**Race.** A folder removed between two polls still meets the server's refusal, worded as today.

## Left to the builder

The shared module's name, the note's component, and how the path wraps on a phone (it must not widen the drawer).

## Tests and docs

- Scan: gone worktree, gone plain folder, present folder, launch folder present with the newest cwd gone, a file at the path, no cwd, cloud, folder coming back.
- Client: the pill's precedence, `resumeEligible`, `continueOffer`, when the note shows, the drawer without a composer and with typed text kept, the Triage row.
- `test/guards/pin-listed.test.ts` lists every file that may say a folder is gone: add the client file, with its check named.
- Docs: `session-surfaces.md`, `sessions.md`, `spawn-resume.md`.
- Last step: `/ui-verify` against the mockups, at desktop and phone width, light and dark.
