# Worktree Gone Pill Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A session whose working folder is gone says so in the list and in the chat drawer, and no longer offers a composer the server would refuse.

**Architecture:** The scan sets `Session.folderGone` with the same folder check `folderRefusal` uses, moved into a leaf module both import. The client derives everything
from that field: a pill, three gates (`resumeEligible`, `stillRunningNote`, `continueOffer`) and a note in the drawer.

**Tech Stack:** Node + TypeScript under `tsx`, React, node-assert suites. No new dependency.

**Spec:** [2026-12-29-worktree-gone-pill-design.md](../specs/2026-12-29-worktree-gone-pill-design.md)

**Mockup:** [mockups](../specs/2026-12-29-worktree-gone-pill-mockups.html), section **A**. Every task that draws a view follows it. Two differences are deliberate: the hint
adds "here", and the class is `ag-pill surface gone`.

**Conventions of this plan** (they override the skill's "assertions as code"): behaviour, signatures and exact test cases, never literal code. The implementer writes the
bodies and may disagree with a detail, saying so in the commit body. Size hints are soft.

## Global Constraints

- Work in this worktree on its own branch. Commit by path; never `git add -A`, never a bare `git stash`. No push, no PR.
- ESM; server imports end in `.js`; `shared/types.ts` first, then the server, then the client.
- No literal colour in `client/src/styles.css`; existing class names stay.
- Comments say why, not what, and wrap at 160 columns. Code and lasting docs cite `docs/subsystems/`, never `docs/superpowers/`.
- Run only the touched suites, `pnpm typecheck` and `pnpm build`. CI runs the full suite.
- One suite alone: `node --import tsx -e "import('./test/<path>.test.ts').then(m => m.run()).then(n => process.exit(n ? 1 : 0))"`.
- Copy, verbatim: `worktree gone` / `folder gone`; hint `this session can’t be resumed here`; body `Its folder <path> was removed. You can still read the conversation.`;
  tooltip `The session’s folder no longer exists on this machine, so it can’t be resumed here. You can still read the conversation.`

## Review Focus

1. A session that `cd`s into a removed subfolder while its launch folder stands: marked, because the server refuses that resume (Task 1).
2. A row from an older server without the field: behaves as today (Task 2).
3. Text half typed when the folder goes: kept in the unsent note, and the drawer stays open on Escape (Task 3).
4. The folder comes back while the drawer is open: the composer returns with the text in it (Task 3).
5. A long path at 375px: wraps, and does not widen the drawer (Task 3).

---

### Task 1: The server sets `folderGone`

**Files:**
- Create: `server/lib/session-folder.ts`
- Modify: `shared/types.ts` (`Session`, beside `processLive`), `server/lib/resume-target.ts` (`isDir`, `folderRefusal`), `server/lib/scan.ts` (`sessionFromRef`),
  `docs/subsystems/session-scan.md`
- Test: `test/sessions/session-folder.test.ts` (create), `test/sessions/scan.test.ts`; `test/spawn/resume-target.test.ts` stays green unedited

**Interfaces — Produces:**
- `Session.folderGone?: { path: string; worktree: boolean }`
- `isFolder(p: string): boolean`: `statSync(p).isDirectory()`, any error is false. `folderRefusal` calls it.
- `folderGoneOf(s: { cwd: string | null; projectPath: string | null; repo: string | null }): { path: string; worktree: boolean } | null`

- [ ] **Step 1: Failing tests.** `folderGoneOf`, on a temporary directory:
  - no cwd → null; an existing folder → null; a regular file at the path → set
  - `<tmp>/repo/.claude/worktrees/x`, `<tmp>/repo/.worktrees/x`, `<tmp>/ab/worktrees/v1/repo` and `<tmp>/repo/.claude/worktrees/x/client`, all missing → `worktree: true`
  - missing `<tmp>/plain` → `worktree: false`; a missing folder itself named `worktrees` → `worktree: false`
  - missing `<tmp>/side` with `projectPath` the same and `repo: 'main-repo'` → `worktree: true`; so for the cwd `<tmp>/side/client`; for the cwd `<tmp>/side-two` → false
  - missing, then created → set, then null
  - Scan: a row whose launch folder exists and newest cwd is a missing worktree → `folderGone.path` is the newest cwd; a row in an existing folder → no `folderGone` key at all
- [ ] **Step 2:** Run both suites. Expected: the new cases fail.
- [ ] **Step 3:** Implement. The field is spread in only when set, like `processLive`. Its type comment says that it is the newest cwd, and why that is not `projectPath`.
- [ ] **Step 4:** Run `session-folder`, `scan` and `resume-target`, then `pnpm typecheck`. Expected: all pass.
- [ ] **Step 5:** Add the field to `session-scan.md`, then commit `feat(sessions): send whether a session's folder is gone`.

### Task 2: The pill and the gates

**Files:**
- Modify: `client/src/lib/surface.ts`, `client/src/lib/resume.ts`, `client/src/lib/continueOn.ts`, `client/src/components/sessions/atoms.tsx` (`Tags`),
  `client/src/components/sessions/ListView.tsx` (`Row`), `client/src/components/sessions/TriageView.tsx` (`QRow`), `client/src/components/sessions/SplitView.tsx` (the `.lrow`),
  `client/src/styles.css` (beside
  `.ag-pill.surface.cloud`), `test/guards/pin-listed.test.ts` (`WORDS`)
- Test: `test/spawn/surface.test.ts`, `test/spawn/resume-eligible.test.ts`, `test/sessions/continue-on.test.ts`, `test/sessions/sessions-view-components.test.ts`

**Interfaces — Consumes:** `Session.folderGone`. **Produces:**
- `SurfacePill` gains `cls: 'dashboard' | 'cloud' | 'gone'`
- `folderPill(s: Pick<Session, 'surface' | 'folderGone'>): SurfacePill | null`, null for `cloud`
- `rowPill(s)`: `folderPill(s) ?? surfacePill(s)`; `surfacePill` keeps its rules
- `goneNote(s, holds): boolean` in `resume.ts`: `folderGone` set, not `cloud`, turn over, nothing held, no `stopState`
- `goneFolderText(path: string): string` in `resume.ts`

- [ ] **Step 1: Failing tests.**
  - `rowPill` with a gone worktree: `dashboard`, `local`, `desktopOwned` and `handOverFailed` rows → `worktree gone`, `cls: 'gone'`, the exact tooltip; `worktree: false` →
    `folder gone`; a `cloud` row → `cloud`; without the field each row answers as `surfacePill` does
  - `resumeEligible` and `stillRunningNote`: a row that is true without the field is false with it
  - `goneNote`: true for `idle` and `incomplete`, and with `processLive` or `desktopOwned`; false for `working`, `question`, each held kind, a `stopState`, `cloud`, and no field
  - `continueOffer`: a resume offer and a copy offer, each null once the field is set
  - `goneFolderText`: `/a/repo/.claude/worktrees/x/client` → `.claude/worktrees/x/client`; `/a/repo/.worktrees/x` → `.worktrees/x`; `/a/plain` → `/a/plain`
  - Components: a gone `dashboard` row shows one `.ag-pill.gone` and no `.ag-pill.dashboard` in List, Tiles, Board, the Triage need card and the Split inspector; a present
    one the reverse. The Triage queue row (`idle`) and the Split list row draw no surface pill today: they show the gone pill, and nothing for a present row
- [ ] **Step 2:** Run the four suites. Expected: the new cases fail.
- [ ] **Step 3:** Implement. List sites print `ag-pill surface ${pill.cls}`. The guard gets an entry for each client file that says the words, naming the server's check.
- [ ] **Step 4:** Run the four suites, `test/guards/pin-listed.test.ts` and `pnpm typecheck`. Expected: all pass.
- [ ] **Step 5:** Commit `feat(sessions): mark a session whose folder is gone`.

### Task 3: The drawer, the docs and the visual check

**Files:**
- Modify: `client/src/components/ChatDrawer.tsx` (head, Surface fact, pinned layer), `client/src/styles.css`, `docs/subsystems/session-surfaces.md`,
  `docs/subsystems/sessions.md`, `docs/subsystems/spawn-resume.md`
- Test: `test/chat/chat-drawer-components.test.ts`

**Interfaces — Consumes:** `folderPill`, `goneNote`, `goneFolderText`.

- [ ] **Step 1: Failing tests.** On an idle `dashboard` row with a gone worktree:
  - the head shows `worktree gone`; the Surface fact still reads `dashboard`, with the new tooltip; no `resume session` button
  - the note shows badge, hint and body with the short path; the same on a `local` row; none on a `working` one, where the head pill stays
  - "Open in desktop app" is still enabled where the host offers it
  - text typed before the folder goes shows in the unsent note, and Escape leaves the drawer open; the folder returning brings back the composer with that text
- [ ] **Step 2:** Run the suite. Expected: the new cases fail.
- [ ] **Step 3:** Implement. The note reuses `.qpanel.resume`, `.qp-head`, `.qp-badge`, `.qp-hint` and `.qp-note`; the path breaks anywhere.
- [ ] **Step 4:** Run the suite, `pnpm typecheck` and `pnpm build`. Expected: all pass.
- [ ] **Step 5:** Update the three docs, run `test/guards/` suites that read docs, commit `feat(chat): say a session cannot be resumed once its folder is gone`.
- [ ] **Step 6:** Run `/ui-verify` against section A of the mockup: List, Triage and the drawer, at desktop and 375px, daylight and midnight. Include a
  plain-folder row with an absolute path over 120 characters: at 375px the drawer has no horizontal scroll. Fix what it finds.
