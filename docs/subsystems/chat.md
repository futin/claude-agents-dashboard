# Chat — history tail and the modal

The `Chat` button on every session opens a **centred modal** with that session's
conversation: newest page on open, live-tailed at the configured refresh rate, "load older"
walking backwards through the whole transcript. Reading the history is read-only; the modal also
holds the Stop button and the question, plan, reply, resume and
[suggested-task](#suggested-tasks) panels. Its layout, with the shapes that were rejected, is in
[DESIGN.md](../../.claude/DESIGN.md) §8.6. When "Open in desktop app" shows and what it says is in
[spawn-resume](spawn-resume.md#launching-in-the-desktop-app).

**A drawer on a fetched row has no Stop control and no permission banner.** That is a drawer opened from Routines, and a Sessions drawer whose session the
project-filtered poll does not carry — a deep link ([tapped push](push-delivery.md#tapping-the-notification)) or a launch outside the saved filter (#421).
Both run on `GET /api/sessions/:id/row`; the live row takes over once the poll carries it.

## What's shown

`parseChatRecord` keeps user text, assistant text and one compact line per `tool_use`. `ExitPlanMode`, `AskUserQuestion` and the Desktop app's `wrap_up` carry
their input as a body, because there the input *is* conversational content. A [remote message](remote-message.md) sent from this drawer is the one `isMeta`
record that shows; its matcher **fails closed**.

**The Tasks card is not chat history.** It reads `session.tasks` and `session.taskPlan`, which the sessions poll already carries, so the drawer makes no
request for it and `/api/sessions/:id/chat` knows nothing of it.

**The PR card** shows the newest pull request the session created, from `GET /api/sessions/:id/pr`. When `gh` cannot answer (not installed, not signed in,
timed out) the card keeps the transcript's number and title and shows one `Status: unavailable · <reason>` row instead.

## Suggested tasks

A desktop session can propose a task for a session of its own (`start_session` with `initiation: "own_initiative"`). The drawer shows each one as a panel
pinned above the foot, whenever it was made: `GET /api/sessions/:id/proposals`, and `POST …/:taskId/start` and `/hide`. What a start launches, the codes and
the store are in [spawn](spawn.md#starting-a-proposed-task). The drawer asks only for a [`local`](session-surfaces.md#which-sessions-are-asked-for-proposals)
session.

**The state comes from the whole transcript** (`server/lib/proposals.ts`), because a proposal can be older than the tail page. Only tool results and the app's
own reminder decide it, never assistant text, and an unknown wording leaves a proposal open. A start wins over a close, whichever comes first.

**A start in the app is seen in two places.** The app's reminder reaches the transcript with the user's next message, which can be long after the click (7.4
minutes at the median, over 10 for 25 of 54 tasks, 2027-01-01). The app's own record of the new session, `local_<uuid>.json`, holds `spawnedFrom.taskId` from
the start, so it is read too. That field is undocumented: without it a start in the app shows only once the reminder arrives.

**Not visible at all:** a card closed with its ✕, or "Do it here" pressed in the app, leaves no record until the session calls `start_session` or
`dismiss_task` for it. The panel keeps it until the user hides it or it is seven days old, which is when the app expires it too.

| Panel | When, and what it offers |
|---|---|
| open | title, brief (with "read all"), folder line, **start session**, **do it here** (only with a composer on screen; fills it, sends nothing), **hide** |
| blocked | the reason in place of **start session**; **hide** still works, but is refused while remote answers are off or the store cannot be read |
| started | one line, `started` or `started in the app`, **open chat** when the session is known; gone once the user has typed here since, or after seven days |
| several | one open task (the newest, until the user opens another), the rest one line each with **start** |
| refused, or failed later | the reason, in the open panel or under the task's line; the task opens for it unless the user has another one open |

A new proposal does not unfold a panel the user folded, nor take the place of one being read. On a phone it starts folded while a question, plan or reply
window shows. **hide** hides it in this dashboard only; the app keeps its card.

Opening, folding and starting replace the control that was pressed, so the panel moves the keyboard focus to what took its place, and only when the focus was
on that task. One `role="status"` region, there as long as the panel is, reads out a start, its refusal and the started line, but nothing that was already so
when the chat opened.

## Links to another session

A `#local_<uuid>` link in a message is the desktop app's id for a session. The chat payload's `links` maps each such id on the page to a transcript id, read
from the [app's session store](session-surfaces.md#the-desktop-registry-and-why-it-is-not-a-shortcut), when that transcript is on disk. A matched link opens
that session's chat; with unsent text or a running dictation in this one it opens in a new tab. An id nothing knows, or one with no transcript, renders as
plain text, not as a dead link.

**A chat is never closed for one that is not there yet.** A session started a moment ago has no transcript, so a link (**open chat** and a continued copy too)
keeps this drawer, asks for the other session's row at once and then on every refresh, and switches when it arrives (`useSessionOpening`). The link reads
`opening…` meanwhile, and after two minutes the wait ends with `That session has no conversation to open yet.` Closing the drawer, opening New session or
another chat, or text typed meanwhile ends the wait without a switch. A continued copy has no link to report that on, so the drawer says
`The copy is running. Find it under Sessions.` from the start. An id from the page's own address (`?session=`) has no drawer to keep: it is waited for
as long, over the board (`chatRowAction`).

## The next-step box with no reply window

A desktop session's next-step box has working buttons only while a reply window is held. Once the row is `local`, its turn is over and no question, plan or
reply window is held, the drawer pins the box read-only, its choices off, as `waiting in the app`. It does not say that a window closed: with the user at the
desk none ever opened, and the transcript does not say which it was.

Two things hold it back. Until the first `/message` poll has answered, nobody knows whether a window is open. And a follow-up sent from this drawer ends its
window before the transcript shows the reply, so a box written before that window opened (`askedAt`) counts as answered; a later turn's box is newer and
shows. A reply from another tab or device is not known here, so there the box can show until the next chat poll brings that reply.

## Mechanism

- **Endpoint:** `GET /api/sessions/:id/chat` (`SessionChat`). Three modes, one handler
  (`serveSessionChat` in `api.ts`), reader in `lib/chat.ts`:
  - no query → **tail**: newest `CHAT_PAGE_MESSAGES` (100) in the last
    `CHAT_WINDOW_BYTES` (512 KB) of the file,
  - `?after=<cursor>` → **live tail**: only the bytes appended since, at most `CHAT_MAX_WINDOW_BYTES` (8 MB) of them per call (#486). A client further
    behind catches up one page per poll from the returned `cursor`; a record larger than the cap is skipped (the cursor jumps past the window) rather than
    stalling the cursor,
  - `?before=<headOffset>` → **older page**: the 512 KB window ending at that offset.

  A tail or older window that holds no message at all doubles backwards until it finds one,
  reaches byte 0, or hits `CHAT_MAX_WINDOW_BYTES` (8 MB).

  `?full=1` composes with all three (`chatQuery` in `client/src/lib/settings.ts` builds the
  string, so the tail, the poll and "load older" can never disagree about it) and lifts the
  per-message caps. Any other value, or its absence, is the capped default.
- **Paging currency is byte offsets** (transcripts are append-only): `cursor` walks
  forward, `headOffset` (the byte offset of `messages[0]`'s line) walks backward,
  `hasMore` is just `headOffset > 0`. A page that kept no message still hands back the first whole line of its window as `headOffset`, so the next older
  page never ends mid-line. Backward pages return `cursor: 0` — they must never
  move the live cursor. `?after=` past EOF (truncation/rotation) returns `reset: true`
  and the client refetches the tail. Bad/negative/non-integer offsets → 400.
- **Markdown:** `lib/markdown.ts` parses the subset transcripts actually use into a tree that `components/Markdown.tsx` turns into elements. **No
  `dangerouslySetInnerHTML` anywhere**, so transcript content can't inject markup; only
  `http(s)`/`mailto`/`#` become `<a>`, and any other target renders as the label with the path on hover. Unrecognised
  syntax stays literal text, so the worst case is the raw text.
- **Four ways out, and no dead back press.** ✕ in the head works everywhere; **Escape**
  likewise; and the **scrim** is now a real exit at every width above `md` (768px), because
  the modal floats with air on every side rather than filling one edge. Below `md` the modal
  is full-screen, so there is no scrim left to tap and ✕ (40px there, a thumb rather than a
  pointer) and back are the exits. The fourth is the browser's **back** button/swipe — the
  one a phone actually has: one synthetic history entry with **no URL change**, so the drawer stays unbookmarkable. The timing rules
  are in `lib/backClose.ts`'s own comments.
- **An unsent draft holds the drawer open (#434)**, and then only ✕ closes it (`useOverlayExit`).

## Tokens spent

The drawer's second card under Context is the session's running spend, and every Sessions view shows the same figure. Context falls when a compaction runs;
this figure does not.

- **Two routes, one reading.** `GET /api/spend?ids=a,b,…` answers every figure on the page in one request; each entry is what `GET /api/sessions/:id/spend`
  would answer for that id, its failure as `error: true`. The batch never waits on a cold fold: it answers after 250 ms at most, and an id whose fold is still
  running comes back `pending: true` (zeros, not a reading) for a later tick to answer.
- **Figure:** `billableApprox` (input + output + cache writes; cache reads are out), by the same rules as the session analysis: main like `analyzeSession`,
  subagents once per `message.id`. Tests pin the two equal once every subagent has finished.
- **`≥` means a minimum:** `compactions > 0`, or `uncountedSubagents > 0` (a finished launch with no readable transcript, or one summing below the harness
  figure). Why neither can be made exact, and why the harness's own figure is only compared, is in the header of `session-spend.ts`.

## Invariants

- **Offsets are BYTES, lines split on `0x0A` before decoding** — a multibyte UTF-8
  sequence can straddle a window boundary, so string lengths must never drive an offset.
  That's why `chat.ts` reads `Buffer`s itself instead of `transcript.ts` `readTail`
  (which returns decoded text). A window that doesn't start at byte 0 begins mid-line;
  that fragment is dropped. A newline-less final line that parses as JSON *is* a complete
  record and is consumed; if it doesn't parse, `cursor` stops before it and the next poll
  re-reads it.
- **⚠️ Path safety:** the id is validated with `ID_RE` and resolved through
  `resolveTranscript(projectsRoot(), id)` — the held transcript listing's refs for that id ([session-scan](session-scan.md)), or failing that `findTranscript`'s
  walk of the directory names that stats only the ones matching the id, so the
  file path only ever comes from an enumeration and is **never joined into a path** (same philosophy as
  `serveSessionDetail` / the configs file endpoint, `serveConfigsFile`).
- **Route matching:** the detail route in `index.ts` is `$`-anchored on the pathname (`/^\/api\/sessions\/([^/]+)$/`), so it cannot answer
  `/api/sessions/:id/chat`, `/spend` or the PR card's `/pr`; a sub-path no route claims is a 404 JSON.

<!-- docs-sync:
  sources:
    - server/lib/chat.ts
    - server/lib/session-spend.ts
    - server/lib/spend-tally.ts
    - server/lib/jsonl-tail.ts
    - client/src/hooks/useSessionSpend.ts
    - client/src/components/sessions/Spent.tsx
    - client/src/lib/sessionSpend.ts
    - server/lib/remote-message-prose.ts
    - server/api.ts
    - client/src/components/ChatDrawer.tsx
    - client/src/components/sessions/SessionStopControl.tsx
    - client/src/components/TasksCard.tsx
    - client/src/components/PrCard.tsx
    - client/src/hooks/usePullRequest.ts
    - client/src/lib/pr.ts
    - server/lib/pr-detect.ts
    - server/lib/pr-status.ts
    - client/src/components/QuestionPanel.tsx
    - client/src/components/PlanPanel.tsx
    - client/src/components/MessagePanel.tsx
    - client/src/components/ResumePanel.tsx
    - client/src/components/Markdown.tsx
    - client/src/hooks/useSessionChat.ts
    - client/src/hooks/useOverlayExit.ts
    - client/src/hooks/useBackClose.ts
    - client/src/lib/backClose.ts
    - client/src/lib/chatFilter.ts
    - client/src/lib/heldBody.ts
    - client/src/lib/composer.ts
    - client/src/lib/markdown.ts
    - server/lib/proposals.ts
    - server/lib/started-tasks.ts
    - server/lib/archived.ts
    - client/src/components/TaskPanel.tsx
    - client/src/components/ReadAllBlock.tsx
    - client/src/components/ExpiredNextStep.tsx
    - client/src/hooks/useTaskProposals.ts
    - client/src/lib/taskProposals.ts
  kind: subsystem
  verified: cf875bf277efd53d7b6e77a15f9720d8106ce331
-->
