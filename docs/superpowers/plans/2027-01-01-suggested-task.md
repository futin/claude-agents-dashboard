# Suggested Task Panel Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A task a desktop session proposes shows as a pinned panel in the chat drawer and can be started from there, once, on any device.

**Architecture:** `server/lib/proposals.ts` folds a transcript into proposals. `server/lib/started-tasks.ts` keeps what this dashboard started or hid. A new
route file joins the two and launches through the existing `launch()`. The client polls the list and draws `TaskPanel` in `.chat-pinned`.

**Tech Stack:** Node built-ins through `tsx`, React, node-assert suites, Playwright for the visual suite.

**Spec:** `docs/superpowers/specs/2027-01-01-suggested-task-design.md`. Read it whole before any task; its tables hold the exact wording, codes and copy.

**This plan gives behaviour and exact test cases, never literal code. That overrides the writing-plans rule that a test step carries code.** Names and
signatures under *Interfaces* are fixed, because other tasks use them. The implementer writes every body and may disagree with a step, saying why in the report.

## Global Constraints

- Server code uses Node built-ins only. ESM, `.js` suffix on server imports, `import type` across the boundary. Types go in `shared/types.ts` first.
- No colour or shadow literal in `styles.css` below the token block. Existing class names stay. New ones extend the `.qpanel` / `.qp-*` family.
- Every user-facing string is copied from the spec's copy table, with its typographic apostrophes.
- Invented names only in fixtures, docs and tests: `billing-api`, `ledger-web`, `reports`.
- Comments say why, not what. Authored text wraps at 160 columns.
- Every file write under `server/` goes through `writeFileAtomic`. Tests never touch the real state dir or the real `~/.claude`.
- No test starts a real `claude`: use `setSpawner`. Nothing calls the live dashboard on 4173, 5174 or their API.
- Each task runs its own suites, `pnpm typecheck` and every suite in `test/guards/`, split into parallel parts. Nobody runs the whole `pnpm test`.
- Commit by path on `feat/suggested-task-card`, 72-column bodies, ending `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`. Never push.

## Review Focus

- Two starts of one task arriving together (a double tap, two devices): one launch, the other answers 409. Task 2.
- **open chat** tapped before the new session has written its transcript: the chat opens by itself once it can, never an error page. Task 4.
- A title holding quotes, brackets or `") as session`: the reminder still marks the right task. Task 1.
- A poll that lands while the brief is unfolded or the panel is folded: both stay as the user left them, and a new proposal does not reset them. Task 4.
- A transcript whose last line is half written, or a call whose result has not arrived: nothing is listed yet, and it appears on the next read. Task 1.

---

### Task 1: Fold proposals out of a transcript

**Files:** Create `server/lib/proposals.ts`, `test/sessions/proposals.test.ts`. Modify `shared/types.ts`, and the guard lists that name every session cache
(`test/guards/session-cache-caps.test.ts`, `test/guards/map-bounds.test.ts`) if they ask for it.

**Interfaces — Produces:**
- `shared/types.ts`: `TaskProposal`, `SessionProposals` (`id`, `proposals`, `error?: true`), `ProposalStartResponse` (`sessionId`), `ProposalConflict` (`error`,
  `startedIn`, `sessionId`), with the fields the spec's API section names. `proposedAt` is an ISO string; every "or null" field is present and null, not absent.
- `readSessionProposals(filePath: string): Promise<SessionFold>`, where `SessionFold` is `{ proposals: FoldedProposal[]; lastTypedMs: number | null }`.
- `FoldedProposal`: `taskId`, `title`, `prompt`, `background`, `proposedAtMs`, `cwd: string | null`, `useWorktree: boolean | null` (null when the field was left
  out), `sourceBranch: string | null`, `elsewhere: 'fork' | 'place' | null`, `status: 'open' | 'started' | 'closed'`, `startedLocalId: string | null` (the app's
  `local_<uuid>`), `startedAtMs: number | null`.

**Behaviour:** the spec's *Reading proposals* table. Follow `pr-detect.ts`: single flight, `foldLinesInSlices`, a byte pre-filter, a bounded cache. A
typed message is `turnKind(userText(…)) === 'typed'` (`transcript-text.ts`) on a record that
is neither `isMeta` nor stamped `hostSaysNotTyped: true`, or a follow-up sent from the drawer, which the CLI
records as `isMeta` and `unwrapRemoteMessage` recognises, as `chat.ts` does.

- [ ] Write the failing cases, run them, and see them fail for the missing module:
  - a proposal with its result is `open`, and every field of `FoldedProposal` has a distinct expected value
  - an error result lists nothing; a call without a result lists nothing until the result is appended
  - `initiation` of `user_asked` and `offer` list nothing
  - the reminder gives `started`, with the local id and the record's time; two reminders in one record mark two tasks
  - the reminder counts in a record whose content is a plain string and in one with `text` blocks
  - the reminder text inside a tool result, and inside assistant text, changes nothing
  - a title of `Fix ("a") as session local_x` still marks its own task, with the right local id
  - `proposal_id` with a result naming `local_…` gives `started`; with the dismissed error result, `closed`
  - each `dismiss_task` wording in the table, one case each; `was already started` followed by a reminder fills in the local id
  - a close then a start, and a start then a close, both end `started`
  - an unknown wording leaves `open`
  - a sidechain copy and an `api-request-blob` record change nothing
  - two proposals in one transcript, one started: only that one changes
  - a file read, grown and read again gives the same answer as one read; a file that shrank is read from the start; a half-written last line is not lost
  - `elsewhere`: `fork`; each of `cwd`, `host`, `preset`, `environment`, `repository` and `target: "cloud"` is `place`; `target: "local"` is null
  - `lastTypedMs`: a typed message sets it; a tool result, an injected meta record and a record holding only
    reminders do not; a record with a reminder and typed text does, and so does a follow-up sent from the drawer; a
    `<side-sessions-event>` note does not
- [ ] Implement, run the suite, the guards and typecheck, and see them pass.
- [ ] Commit: `feat(chat): read proposed tasks out of a transcript`.

### Task 2: List, start and hide

**Files:** Create `server/lib/started-tasks.ts`, `server/lib/task-launch.ts`, `test/spawn/started-tasks.test.ts`, `test/spawn/task-launch.test.ts`,
`test/api/api-session-proposals.test.ts`. Modify `server/api.ts`, `server/index.ts` (routes and the header's route list), `server/lib/spawn.ts`,
`server/lib/archived.ts`, `test/spawn/spawn.test.ts`, `test/sessions/archived.test.ts`.

**Interfaces — Consumes:** everything Task 1 produces. **Produces:**
- `GET /api/sessions/:id/proposals`, `POST /api/sessions/:id/proposals/:taskId/start`, `POST /api/sessions/:id/proposals/:taskId/hide`.
- `SpawnInput.worktree?: string`; `buildSpawnArgs` appends `--worktree <name>` last. `parseSpawnRequest` never sets it, as it never sets `settingsFile`.
- `transcriptIdOf(localId: string): string | null` in `archived.ts`, from the cache both verdicts already fill, so no record is read twice.
- `task-launch.ts`: pure `taskPrompt(prompt, background)`, `taskSessionName(title): string | undefined`, `taskWorktreeName(title, rand: () => string)`,
  `TASK_PROMPT_CAP = 16_000`, and the blocked and base-note rules.

**Behaviour:** the spec's *API* and *Starting one*. Follow `serveSpawn` for the gate order and for which awaits come before the rail. Nothing awaits between the
store check and `launch()`. A failed launch is noticed on the next list or start. The lift to the checkout root asks the drive through the same queue the folder
check uses, never with a synchronous read on a folder that has not answered.

- [ ] Write the failing cases and see them fail:
  - argv: exact arrays with and without a worktree; a `worktree` key in a `POST /api/spawn` body is dropped
  - prompt: brief, blank line, `Background (from the session that proposed this one):`, newline, background; no background gives the brief alone; the first
    character of a slash-command brief stays first; a whole text of 16,000 characters passes and 16,001 is blocked
  - name: ``Fix #12: the `ledger` import`` gives `Fix 12 the ledger import`; `— draft` gives `draft`; 61 letters give 60; `修正` gives undefined
  - worktree name: `Build invoice export` with `ab12` gives `build-invoice-export-ab12`; a cut that lands on `-` leaves no double `-`; `修正` gives `task-ab12`
  - worktree or not: `true`; `false`; left out from a main checkout (no); left out from a linked worktree (yes)
  - `baseNote`: source asked; session in a worktree with an `origin`, loose and packed refs; the same with none (null); both (the source one wins); no new
    worktree (null)
  - folder: a cwd in a subfolder launches at the checkout root; a linked worktree launches in that worktree, not in the main checkout;
    no `.git` anywhere launches in the cwd; a gone and a silent folder still list and refuse a start with the spec's texts; a second list asks no disk again
  - each blocked reason, with the spec's exact text, in the list; the status each gives from start; a blocked one can be hidden
  - every row of the spec's answer table, each gate proven alone with the others open; a body with `project`, `prompt` and `cwd` keys changes nothing
  - a second start is 409 with the first session's id; two starts sent together launch once; a task started in the app is 409 with `startedIn: "app"`
  - a start in the app written to the transcript just before the POST is seen
  - hide removes it from the list; hide twice is 204; start after hide works; hide after start is 409
  - a launch that fails at once, one that fails later, and one whose launch store is gone with no transcript after a minute: each lists `open` with
    `startError`, still does from a second instance, and can be started again, which clears it; the same at 59 seconds still lists `started`
  - store: missing is empty; malformed blocks the list and answers 500 on start and hide with nothing launched; a failed write
    answers 500 with nothing launched; entries
    over eight days go at the next write; a second instance reads what the first wrote
  - list: newest first; seven days and a second old is gone; started is gone once a typed message is newer than the start, and stays when the typed text is in
  the record that carried the reminder; the app's local id becomes the transcript id, or null when no record knows it
  - `transcriptIdOf`: a live record, an archived one, an unknown id, no store at all
- [ ] Implement, run the suites, guards and typecheck, and see them pass.
- [ ] Commit: `feat(spawn): start a proposed task from its session`.

### Task 3: Working links to another session

**Files:** Modify `shared/types.ts` (`SessionChat.links?: Record<string, string>`), `server/api.ts`, `client/src/hooks/useSessionChat.ts`,
`client/src/components/Markdown.tsx`, `client/src/components/ChatDrawer.tsx`. Test `test/api/` (the suite that covers the chat route),
`test/chat/markdown-components.test.ts`, `test/chat/session-chat-hook.test.ts`, `test/chat/chat-drawer-components.test.ts`.

**Interfaces — Consumes:** `transcriptIdOf` (Task 2). **Produces:** `SessionLinks`, a React context exported beside `Markdown`, holding
`{ idOf(localId: string): string | null; open(id: string): boolean }`. Task 4 reuses `open`.

**Behaviour:** the chat answer maps each `#local_<uuid>` in the page's messages that a record knows; the key is left out when there is none. Only a page that
holds such a link waits for the desktop store. The client keeps the maps of all pages it loaded. A known link is an anchor to the dashboard's own
`?session=<id>` address; a plain click opens the chat in this drawer, and when the drawer holds unsent text the browser follows the address in a new tab
instead. An unknown one is plain text. Other `#` links are unchanged.

- [ ] Write the failing cases and see them fail: two links, one known; no link means no `links` key and no store read; a link in an older page; a re-tail keeps
  the map; click opens; click with unsent text does not replace the drawer; unknown renders its label with no anchor; `#heading` still renders as before.
- [ ] Implement, run the suites, guards and typecheck, and see them pass.
- [ ] Commit: `feat(chat): open the session a link names`.

### Task 4: The pinned panel

**Mock:** `docs/superpowers/specs/2027-01-01-suggested-task-mockups.html`, board **A** and **The other states**. Open it before writing any markup.

**Files:** Create `client/src/components/TaskPanel.tsx`, `client/src/hooks/useTaskProposals.ts`, `client/src/lib/taskProposals.ts`,
`test/chat/task-panel-components.test.ts`, `test/chat/task-proposals.test.ts`. Modify `client/src/components/ChatDrawer.tsx`, `client/src/styles.css`,
`test/chat/chat-drawer-components.test.ts`.

**Interfaces — Consumes:** Task 1's types, Task 2's routes, Task 3's `SessionLinks.open`.

**Behaviour:** the spec's *The panel*, its copy table, and every state on the board. The hook follows `usePullRequest.ts` (one request at a time, visible poll,
stale-id guard) and only asks for `surface: local`. Writes go through `postWrite`, with the token prompt and read-only line the other panels show. The brief
uses the plan block's fold and its click and key guards; share that code rather than copying it.

- [ ] Write the failing cases and see them fail:
  - each board state renders its badge, hint, title, folder line and buttons, by exact text; no proposals renders nothing
  - Blocked: the reason shows and there is no **start session**; `startError` shows on an open one; `baseNote` shows
  - Starting: the button reads `starting…`, every action is off, and a second click sends nothing
  - a refused start shows the server's text and leaves the panel usable; either 409 fetches the list again; a lost reply does not say it
  failed
  - started without a session id has no **open chat**; with one, it opens that chat; before the transcript exists the chat opens by itself later
  - three proposals: the newest is open, two are one-line rows with **start**; clicking a row's title opens that one
  - **do it here** is absent without a composer; with one it fills `Do it here: <title>`, sends nothing, and moves typed text to the unsent note
  - **hide** posts, removes the panel, and carries the tooltip text
  - a poll keeps the unfolded brief and the folded panel; a new proposal does not reset them
  - at phone width with a question, plan or reply window showing it starts folded; at desktop width it does not
  - a `dashboard` or `cloud` session never asks
- [ ] Implement, run the suites, guards, typecheck and `pnpm build`, and see them pass.
- [ ] Commit: `feat(chat): pin suggested tasks above the composer`.

### Task 5: The next-step box after its window

**Mock:** the same file, **The other states**, figure "Reply window closed". The spec drops its closing time.

**Files:** Create `client/src/components/ExpiredNextStep.tsx`. Modify `client/src/components/ChatDrawer.tsx`, `client/src/styles.css`. Test
`test/chat/chat-drawer-components.test.ts`.

**Behaviour:** the spec's *Next-step box after the window*. The timeline's own copy folds under it, as it does under a composer.

- [ ] Write the failing cases and see them fail: shows the question and its choices, all disabled, with both lines of copy; absent while a reply window is open,
  while the session works, on a `dashboard` session, when a question or plan waits, when the last turn has no box, and once a user message follows; the timeline
  copy folds; it shows together with a task panel.
- [ ] Implement, run the suites, guards, typecheck and `pnpm build`, and see them pass.
- [ ] Commit: `feat(chat): keep the next-step box after its window`.

### Task 6: Visual cases and docs

**Mock:** the same file, board **A** and **The other states**.

**Files:** Modify `test/visual/fixtures/` and its index, `docs/subsystems/chat.md`, `docs/subsystems/spawn.md`, `docs/subsystems/session-surfaces.md`, and
`docs/overview.md` if its map needs a line. Create `test/visual/task-panel.spec.ts` with its screenshots.

- [ ] Visual cases at 375 and 1280 px, no horizontal overflow: open with a long brief, several at once, started, blocked, the expired next-step box.
- [ ] `spawn.md`: the three routes and their codes; the one exception to "a folder inside `.worktrees` cannot be launched into"; the `--worktree` line under
  accepted limits is no longer true as written; the store file and what a broken one does. `chat.md`: the panel, the links, the expired box.
  `session-surfaces.md`: why only `local` sessions are asked. Follow each doc's `docs-sync` footer.
- [ ] Run `pnpm test:visual`. Only new shots may be added; a changed old shot is a defect to fix, not to re-baseline. Run the docs guards.
- [ ] Commit: `test(visual): cover the suggested task panel`, and `docs: describe starting a proposed task`.

### Task 7: `/ui-verify`

- [ ] Run `/ui-verify` at 375 and 1280 px against `docs/superpowers/specs/2027-01-01-suggested-task-mockups.html`, board A and every figure under **The other
  states**, with fixture data. Fix the defects on the branch.

**Left for a person:** one real proposal started from a phone.
