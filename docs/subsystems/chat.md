# Chat — history tail and the modal

The `Chat` button on every session opens a **centred modal** with that session's
conversation: newest page on open, live-tailed at the configured refresh rate, "load older"
walking backwards through the whole transcript. Read-only, like everything else in the app.
It floats over the scrim with air on every side — 1080px wide, capped at 820px tall, rounded
at the shell radius — so the scrim is a real exit at every width above `md` (768px). Below
that it is full-screen, because a 1080px modal with margins does not fit a phone.

**Two columns inside it** ([DESIGN.md](../../.claude/DESIGN.md) §8.6, mock `#chat`). The head
carries the session name, the project pill and ✕. A 290px **sidecar** on the subtle ground
carries everything the head used to: the live context reading as a metric block (percent,
`tokens / window`, a track, amber at the same 70% threshold the list row uses — one `ctxWarn` in `lib/contextWarn.ts` for both), then a facts
list — project, branch, model, effort (`Session.effort`: the newest main-chain assistant record's `effort`, omitted when null), session, surface, messages loaded, current tool. Below `md` the sidecar
becomes a band over the transcript and drops project, messages and current tool: the head pill,
the foot count and the transcript's last turn already carry them. The context reading
is off the same 3s poll rather than a second read, and it is there because a modal opened
straight from a tapped push ([deep link](push-notify.md)) never showed the list, so this is
the only place that reader sees how full the session is.

**The Session fact is a copy button** (`.chat-facts .f .sid`, shown at every width): it reads the id's first 8 characters and `…`, and a tap puts the
full id on the clipboard — for `claude --resume <id>` or a prompt in another session — then reads `copied` (or `copy failed`) for 1.5s. `lib/clipboard.ts`'s
`copyText` falls back to an off-screen `<textarea>` + `execCommand('copy')` where `navigator.clipboard` is missing (the plain-HTTP LAN shape is not a secure
context) or rejects.

**The Stop control sits in the sidecar, directly under the context and tokens-spent readings** — the same
`sessions/SessionStopControl.tsx` the expanded row renders, so arm, confirm, cancel, `stopping…` + `Force stop`, the token hint and the server's error line
behave identically in both places. It renders only for a session carrying `Session.stopState` and leaves no gap otherwise. It is in the sidecar and not the
head on purpose: on a phone the thumb goes to ✕, and a stop beside it gets hit by accident even behind the confirm step (#211). Below `md` it is one line in
the band. A drawer opened from Routines never shows it: that drawer's session comes from `GET /api/sessions/:id/row`, re-fetched every `refreshMs` while it is
open (`hooks/useSessionRow.ts`) so its status, Resume composer and permission banner stay live, and `serveSessionRow` builds the row without `stopStates`, so
it carries no `stopState`. Only the newest `session →` click may set that row, and closing the drawer supersedes a fetch still in flight, so two quick
clicks end on the second session and a close is never undone by a late answer. The same holds for a Sessions drawer whose session the project-filtered poll
does not carry — a deep link or a launch outside the saved filter — which falls back to that fetched row (`lib/chatRow.ts`) until the poll carries the live
one (#421); the fallback row is re-fetched on the same interval through the same hook (`useLiveSessionRow`, `liveFallbackId`), so it does not freeze;
like every drawer poll it pauses while the tab is hidden and re-fetches at once on return (`startVisiblePoll`).

**A Tasks card sits between the Context card and the facts**, for a session that is executing a plan or has built a task list (the plan's tasks first, else
`TaskCreate` / `TaskUpdate`; the fold is in [sessions](sessions.md#the-task-list-and-why-it-folds-the-whole-file)). `TasksCard` takes `session.tasks` off the
same 3s poll and renders nothing for `null` or `[]`. On desktop it is a head row (`Tasks`, `done / total`), a 6px track and the checklist, and it takes the
column's spare height so the list scrolls inside it while the facts keep their natural height below. Below `md` it follows the Context card's band shape: one
baseline of `Tasks`, `done/total`, the first running task's `activeForm` (else its subject, else `Next: …` for the first pending one, else `All done`) and a `▾
list` cue, over a 4px track. Tapping the line unfolds the same list, capped at 40% of the viewport and scrolling inside.

**The head names the plan.** When `session.taskPlan` is set the desktop head reads `Plan · <name>`, `<name>` being the plan's basename with a leading
`YYYY-MM-DD-` removed (`2026-10-07-plan-progress` → `plan-progress`), and the full basename sits in the label's `title`; without a plan it reads `Tasks`. The
phone's folded line reads `Plan` or `Tasks` the same way (no room for the name). A long name ellipsises on one line and the count never shrinks. The desktop
card column is `flex-wrap:nowrap; align-items:stretch`: the phone `.kv` row's wrap and baseline alignment, carried into it, widened the head past the card and
collapsed the gauge track to 0px. Rows are the plan's tasks with the status the transcript recorded;
[sessions](sessions.md#the-task-list-and-why-it-folds-the-whole-file) has the signals and the cases that show no card.

**A PR card sits under the Tasks card** once the session has created a pull request — the newest one only. `GET /api/sessions/:id/pr` finds it in the
transcript (`server/lib/pr-detect.ts`): a `gitOperation.pr` record marked `created` decides alone, and contributes nothing unless its URL has the `https://<host>/<owner>/<repo>/pull/<n>` shape,
else the last github PR URL in a `gh pr create` result;
a `pr-link` record never counts, because it also names PRs the session only looked at. The route reads the transcript with `readSessionPrAsync`, the same
fold in 1 MB slices with a yield between them, so a cold read of a long transcript never holds the event loop (#721). `server/lib/pr-status.ts` then reads the live state with
`gh pr view --json …` (10s timeout, `GH_NO_UPDATE_NOTIFIER=1`, `GH_PROMPT_DISABLED=1`) and caches it per URL: 20s while a check runs, mergeability is
still being computed or `gh` failed, 60s once settled, for good once merged; 60s once closed, since a closed PR can be reopened; with one shared
launch per URL in flight. `usePullRequest` polls at
the board's refresh rate, keeps the last card on a network error or an `error` answer, and drops an answer whose `id` is no longer the open session. On
desktop the card is a head (`PR #n`, the state pill), the title linking to GitHub, `head → base`, and the Checks (with a bar), Review and Merge rows — a
merged or closed PR swaps the rows for one `into main · 2h` line. Below `md` it folds like the Tasks card into one `PR #n` band carrying the pill and a
summary (`3/4 checks · review required`), the rows opening under it. When `gh` cannot answer (not installed, not signed in, timed out) the card keeps the
transcript's number and title and shows one `Status: unavailable · <reason>` row instead.

The **All / Text / You** filter is not in that column: it narrows the transcript, so it sits
in the **foot** at the right edge, just past the `n of m shown` count it changes — control
and readout on one line, and no chrome row spent on either. Still the board's segmented
switch (`.seg`), sized down to foot scale; on a phone the foot wraps and the switch takes the
second row full width. Head / a rail over the transcript / a popover button / a floating pill
were the other four placements drawn in the mock.

This modal is also where [remote answers](remote-answer.md) surface: a pending question
renders as a panel pinned over the transcript's bottom edge, a proposed plan does the same
through `PlanPanel` (see [remote-plan](remote-plan.md)), and a turn-end reply window through
`MessagePanel` (see [remote-message](remote-message.md)). All three stores hold one entry
per session and a session can only be parked on one thing at a time, so in practice at most
one of the three ever renders. A fourth pinned panel is not a hold at all: an ended
`dashboard`-surface session gets the resume composer (`ResumePanel`, see
[spawn](spawn.md#resuming-an-ended-session-resume)), which renders precisely when none of
the three do — nothing pending and the turn over — so it can appear under `MessagePanel`'s
"gone" note as the hand-off. When the process is still alive but this server holds no handle
for it (`Session.processLive`; a restart, an orchestrator run, a pending background Monitor),
the composer is replaced by a `still running` note on the same `qpanel` classes — see
[spawn](spawn.md#processlive-the-live-process-this-server-cannot-signal).

**"Open in desktop app" is a head button, not a panel.** On a headless `dashboard` session the drawer head carries `.chat-desktop` (inside
`.chat-desktop-wrap`, before the close button) when the health poll reports `desktopAvailable`; it POSTs `{resume: <id>, surface: 'desktop', prompt: ''}` to
`/api/spawn`, the [hand-over](spawn.md#launching-in-the-desktop-app) to the app. `handOverState` (`client/src/lib/resume.ts`) decides what the button says:
`hidden` (host cannot open the app, or the session is not `dashboard`), `offer` (turn over, nothing held, not `desktopOwned`), `stop-first` (a held
question/plan/reply, `stopState`, `processLive`, or any status but `idle`/`incomplete`) and `owned` (`Session.desktopOwned`). Only `offer` enables it. A
`role="status"` line (`.chat-desktop-note`, worded by `handOverNote` in the same file) sits beside it: `Stop it first` or `Already open in the desktop app` for the two disabled states,
`Opened in the desktop app.` after a 200, `Couldn't open the desktop app.` for the 500 `open failed` (`handOverErrorText`), and any other refusal as the
server worded it (the 409s). On a `Session.handOverFailed` row it also carries `Couldn't move this session to the desktop app, so it stayed here.`
(`handOverFailedText`): on an `offer` row after those results, so a retry's own outcome is never hidden, and on a `stop-first` row ahead of `Stop it first`.
It is UX, not the boundary: the server re-checks and 409s. The button is separate from the resume composer on purpose. For an
idle, unowned `dashboard` row both show, so the user picks the surface; once the session is `desktopOwned` neither is offered (`resumeEligible` is false, and
`handOverState` says `owned`). The composer is also withdrawn the moment a hand-over succeeds, before the row turns `desktopOwned` (the app writes its
registry record seconds later), so a second writer is never one tap away. The Sessions, Git and Routines drawers all pass `desktopAvailable` from the health
poll. At phone width the button's wrap never shrinks (`.chat-desktop-wrap{flex:none}`, its note wraps to the button's width through `contain:inline-size`);
the title and the project pill give way.

**A pinned panel floats over the transcript; it does not push it.** The transcript body and a
single `.chat-pinned` layer are siblings in `.chat-stack`, a relative box that fills the
column, and the layer is absolutely positioned against its bottom edge. Consequences, all of
them load-bearing:

- The transcript's height is **identical** whether a panel is pinned or not, so a question
  arriving mid-read never reflows the sentence being read. Measured: 703.2px in both states.
- The layer is as tall as its own content — no fixed fraction — and stops at the height of
  the stack, scrolling inside itself from there. The cap is `calc(100% + 1px)`, not `100%`:
  at exactly 100% the topmost panel's own hairline lands a pixel *under* the head's bottom
  one and the two read as a doubled border with a sliver of paper trapped between.
- **No shadow.** §5 floats exactly two things on this board — the chart tooltip and the app
  shell — and a panel inside the modal is neither; its 1px `--hairline` is the whole
  separation. (The modal itself does take the shell's lift: over the scrim, it *is* the shell.)
- The transcript's tail can always be scrolled clear of the panel, because its bottom padding
  is `calc(40px + var(--pinned-h,0px))` — 40px of air plus the pinned layer's live height.
  `ChatDrawer` writes `--pinned-h` from a `ResizeObserver` on `.chat-pinned`, so a panel
  appearing, a textarea growing a line and the panel going away all land as padding; and when
  the reader is already at the tail, the same callback re-pins it. The measurement is
  `offsetHeight`, not a bounding rect: `.shell{zoom}` multiplies the rect but not the layout
  box, and what goes back is a style px. A constant pad was not enough — a composer is taller
  than 40px, so the newest turn sat under it with no way to reach it. `.chat-body` declares
  its padding three times (base, phone, the `min-width:768px` restore) and `test/chat/chat-pinned-pad.test.ts`
  asserts all three carry the var; two out of three reads as fixed at one width only.
- One layer rather than five, so the panels keep stacking in normal flow inside it and the
  layer — not each panel — is what caps and scrolls.

## What's shown

`parseChatRecord` (pure + unit-tested) keeps user text and assistant text, plus one
compact line per `tool_use` (`{ name, detail }`, detail from the **reused** `describeTool`
in `transcript.ts`). Exception: for `ExitPlanMode`, `AskUserQuestion` and the Desktop app's `wrap_up` the input *is*
conversational content, so the full body (the plan markdown / questions+options composed
as markdown / the wrap_up's next-step box, `wrapUpBody`) rides along as `ChatToolCall.body` — capped at `TOOL_BODY_CAP` (20 KB by
default, `bodyTruncated` flag) — and renders as a collapsible `<details open>` block
(`.cmsg-plan`) instead of the one-liner; the `text` filter keeps body-bearing messages. While a question or plan is held, the newest matching body
renders closed, because the pinned panel already shows it (`lib/heldBody.ts`, [remote-answer](remote-answer.md)). A `wrap_up` body folds the same way while
`MessagePanel` or `ResumePanel` draws its next-step box above the composer (`heldWrap` in `ChatDrawer.tsx`).

Dropped: records with no user/assistant `message.role` (`last-prompt`, `custom-title`,
`queue-operation`, `attachment`, `system`), `api-request-blob` records (`isConversationRecord` in `transcript.ts`: they replay each API request's
turns with the same role and content and no uuid, so a role-keyed reader would show every turn twice), `isSidechain` records (subagent traffic —
`SessionDetail`'s agent timeline already covers it), `isMeta` records, `thinking` blocks,
`tool_result` bodies (they're most of a transcript's bytes and all noise here),
`<system-reminder>` spans, and anything empty after that filtering. Text is capped at
`TEXT_CAP` (2000 chars) with a `textTruncated` flag.

**One `isMeta` exception: a [remote message](remote-message.md) sent from this drawer.**
A follow-up typed into `MessagePanel` comes back as a Stop-hook block, which the CLI
records as an `isMeta` user record whose content is `messages.ts` `composeReason` output
under a `Stop hook feedback:` line — so the plain meta filter made the message you just
sent invisible in the history you sent it from. `unwrapRemoteMessage` unwraps that one shape
and the record becomes an ordinary user message carrying only your typed text; the caps,
`<system-reminder>` strip and `text`/`you` filters then apply to it like any other. It is
**not** marked as remote — a message you sent is a message you sent. The matcher and
`composeReason` share one leaf module, `remote-message-prose.ts`, which imports nothing — so
the read path never pulls in the reply-window store, and the two cannot drift apart. Both
ends are anchored, so anything else **fails closed** — a record from some other Stop hook
is dropped as before, never shown half-unwrapped.

**Both caps are a request parameter, not a constant.** `parseChatRecord` takes a `ChatCaps`
(`{ text, toolBody }`) that defaults to `DEFAULT_CAPS`; `?full=1` swaps in `NO_CAPS`
(`Infinity` for both, so the compare/slice arithmetic is unchanged). It has to work this way
round: truncation happens here, server-side, so a "show me the whole message" toggle in the
drawer could not undo it after the fact — the bytes were never sent. See
[settings](settings.md) for the switch that sets it. The uncapped page is still bounded: a
page never reads more than one `CHAT_WINDOW_BYTES` window, so lifting the caps raises the
worst case to the window size, not to the transcript size.

**The Tasks card is not chat history.** It reads `session.tasks` and `session.taskPlan`, which the sessions poll already carries, so the drawer makes no
request for it and `/api/sessions/:id/chat` knows nothing of it. Three behaviours are deliberate:

- **One DOM serves both widths.** The drawer has no `matchMedia` and the stylesheet is mobile-first, so the `<ol>` is always rendered and folding is a `.folded`
  class on the card: the base (band) tier hides the list under it, and a rule inside the `min-width:768px` block shows the list regardless, so on desktop the
  class does nothing and the folded line gives way to the head row. A `max-width` query is not available — `test/guards/breakpoints.test.ts` fails on one. Fold state
  is component state, not persisted.
- **The list scrolls to the running task once.** The first time the card has something to show, the first running task (else the first pending) is centred by
  setting the list's own `scrollTop` — `scrollIntoView` would drag the drawer and the page — and never again, so a later poll does not fight a reader who
  scrolled away. A folded phone list is `display:none`, has no geometry and cannot be scrolled, so the one scroll waits for the first unfold instead of being
  spent.
- **Never an empty card.** No tasks and an all-deleted list both render nothing; a list with nothing started says `Not started`, a finished one
  `✓ All tasks done` with the bar in `--ink3`.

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
  reaches byte 0, or hits `CHAT_MAX_WINDOW_BYTES` (8 MB). A screenshot `Read` is one base64
  tool_result record, seen at 1.35 MB and four in a row, and renders nothing — so without the
  widening the page behind it came back empty and the drawer went blank until newer messages
  arrived.

  `?full=1` composes with all three (`chatQuery` in `client/src/lib/settings.ts` builds the
  string, so the tail, the poll and "load older" can never disagree about it) and lifts the
  per-message caps. Any other value, or its absence, is the capped default.
- **Paging currency is byte offsets** (transcripts are append-only): `cursor` walks
  forward, `headOffset` (the byte offset of `messages[0]`'s line) walks backward,
  `hasMore` is just `headOffset > 0`. A page that kept no message still hands back the first whole line of its window as `headOffset`, so the next older
  page never ends mid-line. Backward pages return `cursor: 0` — they must never
  move the live cursor. `?after=` past EOF (truncation/rotation) returns `reset: true`
  and the client refetches the tail. Bad/negative/non-integer offsets → 400.
- **No cache.** Unlike `agents-cache.ts` there's no accumulated reducer state to keep, so
  every call is already `O(window)` or `O(min(appended bytes, 8 MB))`. Measured on an 805 KB
  transcript: tail page ≈ 10 KB, idle poll ≈ 110 bytes.
- **Filter (`lib/chatFilter.ts`, pure + unit-tested):** the board's segmented switch — the
  same `.seg` the sessions toolbar picks a view with, sized down — sitting in `.chat-foot` beside the `N shown` count it changes (full-width on a phone):
  `all` / `text` / `you`. A transcript is mostly tool traffic (dozens of
  near-identical `Edit <path>` lines), so `text` drops messages with no text at all
  (tool-only turns) and `you` keeps only user prompts. **Client-side on purpose:**
  switching is instant and keeps every page already loaded — a server-side `?text=` param
  would mean refetching and losing the loaded history. Consequence to accept: a filtered
  page is sparse (a 47-message page can show 4), so the footer reports `4 of 47 shown`
  and "load older" stays the way to see more. Persisted as `dashboard.chatFilter` and
  re-validated with `isChatFilter` on read. Switching filters re-anchors to the live tail
  rather than being mistaken for a prepend (the layout effect compares a `prevMode` ref
  before the first-uuid check).
- **Markdown:** message text *is* markdown, so `lib/markdown.ts` (pure, unit-tested, zero
  deps) parses the subset transcripts actually use — headings, `**bold**`, `*italic*`,
  inline code, fenced code, GFM tables, bullet/numbered lists (nested as real sub-lists by `listTree`; a numbered list keeps its written numbers across
  blank lines and starts at its first one), blockquotes, rules, links —
  into a block/inline tree that `components/Markdown.tsx` turns into elements. **No
  `dangerouslySetInnerHTML` anywhere**, so transcript content can't inject markup; only
  `http(s)`/`mailto`/`#` become `<a>`, and any other target (repo-relative paths like
  `[api.ts](server/api.ts)`) renders as the label with the path on hover. Unrecognised
  syntax stays literal text, so the worst case is the raw text we showed before.
  Deliberately omitted: `_underscore_` emphasis (would fire inside `snake_case` /
  `__init__`), nested blockquotes, reference links, inline HTML. Emphasis honours
  CommonMark flanking, so `2 * 3 * 4` stays literal. A fence closes the CommonMark way — the
  opener's character, at least its length, nothing but whitespace after, at any indent (a list-nested fence) — so a four-backtick
  fence can wrap an inner ```` ``` ```` block. A table row splits only on a `|` that is not
  escaped (`\|` is a literal pipe) and not inside a code span. Paragraphs keep hard line breaks via
  `white-space:pre-wrap` on `.md-p`; wide tables and code blocks scroll inside their own
  box so the drawer never scrolls sideways.
- **Client:** `ChatDrawer` is a `React.lazy` default export (own chunk; the sessions
  bundle is unchanged), keyed by session id in `SessionsView` so switching sessions
  remounts the tail. `useSessionChat` keeps `cursor`/`headOffset` in `createChatPaging` (`client/src/lib/chatPaging.ts`, node-tested in
  `test/chat/chat-paging.test.ts`) — outside React state, so the poll always sees the latest without re-arming — and it holds four rules: no poll before the
  first page lands (`?after=0` would ship up to 8 MB of the file's start); one poll out at a time, because `?after=` is stateless and two polls with the same cursor would
  append the same page twice when a poll outlasts the refresh interval; an epoch per (re)tail, so a poll or "load older" page fetched before a reset
  is dropped instead of merged into the new transcript; and a failed tail retries. `endTail` answers `land`, `stale` or `failed`, and `failed` — no page
  (a network error, a non-2xx status whatever its body, or unparseable JSON), or `error: true`, whose cursor 0 must never become `?after=0` — keeps the
  polls held and arms `retryDue`, so the next tick re-tails where it would have polled.
  The retry leaves `loading` alone, so the error text stays up until one lands. Every request goes through `pollFetch` (`client/src/lib/pollSeq.ts`), so a hung one
  fails at 30s instead of holding its slot. The drawer's polls (chat, detail, spend, PR, pending replies) pause while the tab is hidden and poll at once on
  return (`client/src/lib/visiblePoll.ts`). The array is capped at `CHAT_KEEP_MAX` = 500 messages (five server pages) while the reader follows the tail: an
  append that would pass it re-tails instead (`trimDue`), so the newest page replaces the array and "load older" walks back from its `headOffset` — a message
  carries no byte offset, so the oldest cannot be dropped in place. A reader scrolled up is never re-tailed under; the array may grow past the cap while they
  read. Scroll: an append
  auto-scrolls only when the reader was already within 40px of the bottom; a prepend
  restores position by the height the new page added (`scrollHeight` captured at click
  time, prepend detected by a changed first-message uuid while a "load older" is pending — `prependPending`, set on the click and cleared once the page
  lands or is dropped). A first message that changes with none pending is a re-tail (a reset transcript, or the cap), which replaced the list: it lands at
  the tail and re-arms following. Only the reader moving the position stops the following: a scroll event away from the tail turns
  it off only when `scrollTop` moved off the last position the drawer wrote or saw, so the event of the drawer's own tail write, landing after the phone band above the
  transcript grew as its spend and PR cards answered, no longer reads the shrunk box as "scrolled away" and skips the resize re-pin (#695). Those rules,
  and the filter-change jump to the tail, are `scrollAnchor`, `followsAfterScroll` and `atTail` in
  `client/src/lib/chatScroll.ts` (node-tested in `test/chat/chat-scroll.test.ts`); `ChatDrawer` keeps the refs and applies what they return. ⚠️ That restore needs
  `overflow-anchor:none` on `.chat-body`: Chrome's **scroll anchoring** performs the same
  correction on its own, so with it on the adjustment lands twice and the transcript jumps a
  whole page on every "load older" (measured: ~1400px of drift, 0 with the rule). `chatId` is
  **not** persisted — session ids churn (same reasoning as row expansion in
  [view-persistence](view-persistence.md)).
- **Four ways out, and no dead back press.** ✕ in the head works everywhere; **Escape**
  likewise; and the **scrim** is now a real exit at every width above `md` (768px), because
  the modal floats with air on every side rather than filling one edge. Below `md` the modal
  is full-screen, so there is no scrim left to tap and ✕ (40px there, a thumb rather than a
  pointer) and back are the exits. The fourth is the browser's **back** button/swipe — the
  one a phone actually has. `useBackClose`
  (over the pure `lib/backClose.ts`) pushes one synthetic history entry when the drawer
  mounts and closes on the popstate that pops it. The entry carries **no URL change**, so
  the drawer stays unbookmarkable (see [view-persistence](view-persistence.md)); the push
  is deferred to a macrotask so StrictMode's arm→teardown→arm cannot let an in-flight
  `back()` pop the second entry; an arm that comes due while another overlay's `back()` is still in flight — the phone menu's version chip opening
  What's new — waits for that popstate and pushes on a fresh macrotask, which is why `browserHost()` returns one object per page (the in-flight count is kept
  per host); and every close by another route spends the entry with
  `back()` first, because an entry left on the stack is a back press that visibly does
  nothing. If `pushState` throws (Safari's throttle, `file://`) the arm goes inert and the
  drawer behaves exactly as it did before — teardown must never `back()` in that state.
- **An unsent draft holds the drawer open (#434).** While any composer it renders holds non-whitespace text — `ResumePanel`'s follow-up,
  `MessagePanel`'s reply, `PlanPanel`'s revision feedback or `QuestionPanel`'s typed "Other" answer (#519; a picked option alone is no draft,
  and neither is text left behind a deselected Other, whose box is gone, #596; `questionDraftHeld`) — Escape, the scrim and Back leave it open, silently, and only ✕ closes it: the job drawer's
  rule (#376, [routines](routines.md)). Each panel reports its own draft through an `onDraft` prop, `false` again once no composer shows the text (sent,
  dismissed, window gone; `replyDraftHeld` in `pendingReply.ts` for `MessagePanel` and `PlanPanel`) or the panel unmounts; `ChatDrawer` ORs one flag per panel into a `keepOpen` ref, so one panel clearing never releases another's.
  A refused Back re-arms through `useBackClose`'s `rearm`, since that press spent the history entry. No `window.confirm`: a dialog on a phone is worse
  than a drawer that stays open.

- The `Chat` button (`ChatButton` in `sessions/atoms.tsx`, `.cbtn`) sits inside the clickable
  card and stops its click from propagating — so opening the drawer never also toggles the row.
  It also carries the row's held states: `Answer` / `Plan?` / `Reply?` / `Allow?` are the
  same one control with a different label and tone, since all four open this drawer.

## The pinned panels' own shapes

All five share `PanelChrome`'s head (badge · hint · minimise caret) and the `.qpanel`
paper-plus-hairline body; the badge's tint names the kind of wait, in the tone the row's own
chat button already uses for it — amber "you can act from here" (question), the Task/plan
magenta (plan), green for a turn that finished cleanly (reply window), neutral for a session
that has ended (resume), and mustard for the permission banner, which is a sign rather than a
control since nothing outside that terminal can answer it.

`QuestionPanel`, `PlanPanel` and `MessagePanel` each have two refusal rows above their actions, both `.qp-token`. A 403 `bad token` shows the token field
(`needsToken`; `components/TokenPrompt.tsx`, the one copy every write panel draws, `ResumePanel` included). A 403 `read-only from this network` shows `READ_ONLY_TEXT` from `lib/writeRefusal.ts` (`readOnly`) and no field, because no token was set for
the field to supply ([remote-access](remote-access.md)).

- **`QuestionPanel` is the terminal's AskUserQuestion dialog, not a chip wrap.** The question
  is the heading; each option is a full-width row — 15/500 label over a 13px description —
  and the picked row takes an ink border plus ring and a paper fill. Each row carries
  **exactly one mark**, in the right margin, and which one says how the question is answered:
  a pick-one question shows the keyboard number its terminal dialog answers to (`.qp-key`), a
  pick-any question a box that is empty until picked and ink-filled with a check
  (`.qp-check`). Never both, and never a second box on the left. `Other` is the last row,
  numbered or ticked like the rest, carrying its free-text field inside the same
  `.qp-otherbox` block — and the **block** wears the picked state, so it reads identically to
  any other picked row. The two actions are right-aligned beneath, the terminal hand-off
  first and the send as the only ink button, disabled until every question is answered.
  Rows because that is the layout the reader already answers at the keyboard, and because a
  full-width row is the phone target for free.
- **`PlanPanel` has no `show plan` button.** It was shaped like an option row, so it read as
  an answer — and once the panel floats over the transcript it hid the only copy of the plan
  the reader could reach. It is a titled block: an 11px `plan` kicker, the plan's **own first
  markdown heading** as the title (derived by `splitPlan()`, which also strips that heading
  from the body so it is not printed twice — never a second label typed here, which would
  drift from it), and a `read all` fold on the right (a `Chevron` that flips up when open), over a `--strip-hi` box clipped at
  104px under a gradient fade. The whole clipped box is the control (a `div role="button"`,
  not a `<button>`: a plan's markdown carries links, and an `<a>` inside a `<button>` is both
  invalid and unreachable — a click on an anchor is let through). Expanded, the box takes
  **no `max-height` of its own**: the panel grows with it under the float rule, and the
  pinned layer — not the plan — is what scrolls at the cap.
- **The two composers (`MessagePanel`, `ResumePanel`) take the Desktop app's keys** (`client/src/lib/composer.ts`, wired by `ComposerSuggestion.tsx`).
  Enter sends, under the same guard the send button has. Shift+Enter (and Alt+Enter) breaks the line. An IME mid-composition swallows nothing.
  On a coarse pointer (`(pointer: coarse)`, the test styles.css already makes) Enter stays a newline: a phone keyboard has no Shift, so the send
  button is the only way to send there.
- **Tab takes a suggestion the session's own turn supports, never a guessed one.** Three sources, in precedence order. (1) `parseChatRecord` sets
  `suggestion` on a `mcp__ccd_turn__wrap_up` tool line: the first button's `message`, or its `label` when the button has no message. The first button
  only: when it is an app action (`commit`, `create_pr` …) there is no suggestion, because the next button is the alternative, typically "Not now", and
  offering it would invert the recommendation. Only Desktop sessions call wrap_up. (2) and (3) serve `claude -p` sessions, which never do: `parseChatRecord`
  also sets `ChatMessage.suggestions` (`{ echo?, marker? }`) on an assistant message with text, and the Shared `suggestionSource` setting
  ([settings](settings.md)) picks which one the composer reads: `echo` (default), `marker` or `off`. **A wrap_up suggestion wins in every mode, `off`
  included**: the setting governs the two text sources only, never the Desktop app's own button. `latestSuggestion(messages, source)` walks the
  **unfiltered** page from the end and stops at the first user message, so an answered turn's suggestion goes stale; failing a wrap_up it takes the
  newest assistant message with text of the waiting turn and reads `suggestions[source]`.
  **Echo** (`echoSuggestion`, `server/lib/suggest.ts`) turns the turn's closing offer into the reply that accepts it, and returns nothing when unsure.
  Only the last non-empty line counts, with `**` dropped; it must end in `?` and carry exactly one (outside backticks), and only its last sentence is read.
  It needs an offer trigger (`do you want me to`, `would you like me to`, `want me to`, `should I`, `shall I`, `do you want to`, `would you like to`) with no
  `what/which/where/how/when/who/why` before it. The text after the trigger is the reply: cut at the first top-level `, ` or ` or ` when an ` or ` offers
  a choice (outside backticks and parentheses), nothing at all for a bare `either`/`both`/`one`/`which`, first and second person swapped (`me`↔`you`,
  `my`↔`your`), capitalised. A trigger with nothing after it answers `Yes`, and `What next?`-style questions yield nothing. **Marker**: a session spawned
  with the marker prompt ([spawn](spawn.md#the-suggestion-marker-suggestmarker)) ends an offering turn with `<!-- suggest: reply -->`, and the server lifts
  the last one's content. `extractMarker` strips every single-line marker from the message text **in every mode**, `off` and `echo` included, so a
  session launched under `marker` never shows the comment after the setting changes; a marker alone on its line goes with the line. A marker quoted inside an
  inline code span or a fenced block is left as text and never counts. Both are capped at `SUGGESTION_CAP` (1000) characters.
  The empty box shows the suggestion as its placeholder, and a dashed `.qp-suggest` chip under it is the tap target for phones (its `Tab` hint hides
  on a coarse pointer). Tab with text in the box, or Shift+Tab, moves focus as usual.
- **A wrap_up's whole next-step box shows, not only its first button (#794).** Desktop's tool result tells the model not to repeat the box's question in
  prose, so the question exists only in the wrap_up input. `parseChatRecord` sets
  `nextStep` (`{ ask, recommended, choices: [{ label, reply }] }`) on the wrap_up line: `ask` is the question (null when the box has none), `recommended`
  says whether the box's first button is a reply, and `choices` lists every reply button in order, each with its `message` as `reply`, or its `label` when
  it has none. App-action
  buttons are skipped: unlike `suggestion`, the list offers every reply. The same line gets a markdown `body` ("suggested next steps"): the question, then
  one bullet per button, with `(Recommended)` on the first only when `recommended` is true. `recap` stays out, because the closing text says it.
  `latestNextStep` walks the page the way `latestSuggestion` does. `MessagePanel` and `ResumePanel` draw the result above the composer with
  `QuestionPanel`'s classes: the question in `.qp-qtext`, one `.qp-opt` row per choice, and a `.qp-chip` "Recommended" on the first when `recommended` is true. Tapping a row puts its
  reply in the composer to send or edit. The composer, whose placeholder reads "Or write your own reply", is the custom answer, so there is no Other row.
  While the list has rows the `.qp-suggest` chip is not drawn, because the first row replaces it. Tab still takes `suggestion`.

## Tokens spent

The drawer's second card under Context is the session's running spend (`useSessionSpend`, `lib/sessionSpend.ts`), read from
`GET /api/sessions/:id/spend` (`server/lib/session-spend.ts`) on the Settings refresh interval, while the drawer is open. The poll follows the `pollSeq` rule: it
skips a tick while a request is out and applies only the newest answer, so a late, older answer can never step the figure back. Context falls when a compaction runs;
this figure does not, because transcripts are append-only, a replayed turn dedupes by `message.id` and the summary record is skipped.

- **Figure:** `billableApprox` (input + output + cache writes; cache reads are out), by the same rules as the session analysis: main like `analyzeSession`,
  subagents once per `message.id`. Tests pin the two equal once every subagent has finished.
- **The main figure rides the agents cache.** The main transcript is folded once, in the same pass as the drawer's agents list (`readSessionFoldAsync`,
  `agents-cache.ts`, in yielding slices; the reducers are `spend-tally.ts`), so a first open reads it once for both cards and an Analytics sweep cannot evict that fold.
- **The subagent cache is shared with Analytics.** `readSubagentUsage` in `session-spend.ts` folds every subagent transcript for `analyzeSession` through the
  same per-session entry (LRU over 32 sessions; the server uses its sliced twin `readSubagentUsageAsync`), so a file this poll has followed is not read again when Analytics opens, and the reverse. That entry holds
  subagent tallies only, so an Analytics sweep that evicts it costs the drawer a re-read of its subagent files, never of the main transcript.
- **Subagent files fold in yielding slices too** (#803). `readSessionSpendAsync` reads at most 1 MB of them per event-loop turn, counted across files, so a
  cold open of a session with many or large subagents never stalls the other requests. Overlapping reads share one follow per file. `readSessionSpend` is the
  synchronous twin the tests hold it equal to.
- **`≥` means a minimum.** It shows when `compactions > 0`, because the compaction call itself is recorded nowhere (no usage near the boundary in 3 transcripts,
  0 `agent-*compact*` files in 74 subagent dirs, 2026-11-05), or when `uncountedSubagents > 0`: a finished launch with no readable transcript, or one summing below the
  harness figure.
- **The harness's `AgentJob.tokens` is never added.** It is final context size, not spend, so it is only compared. A running launch with no file yet adds nothing and is not uncounted.
- **Only a transcript a launch claims counts,** by `agentId`, then by the sidecar's `toolUseId`. Each file joins once, so a resumed row sharing one adds nothing.
- A failed poll keeps the last good snapshot. An error as the first response draws no card.
- Below `md` it follows the Context card's band shape: one row of label, total and split.

## Invariants

- **Offsets are BYTES, lines split on `0x0A` before decoding** — a multibyte UTF-8
  sequence can straddle a window boundary, so string lengths must never drive an offset.
  That's why `chat.ts` reads `Buffer`s itself instead of `transcript.ts` `readTail`
  (which returns decoded text). A window that doesn't start at byte 0 begins mid-line;
  that fragment is dropped. A newline-less final line that parses as JSON *is* a complete
  record and is consumed; if it doesn't parse, `cursor` stops before it and the next poll
  re-reads it. Same rules — and same oracle-equivalence test style — as `agents-cache.ts`, whose sliced fold applies the EOF parse only on its last slice
  (`followJsonl`'s `eof: false` in `jsonl-tail.ts`): mid-fold, a newline-less fragment is a cut through a line and is only buffered.
- **⚠️ Path safety:** the id is validated with `ID_RE` and resolved through
  `resolveTranscript(projectsRoot(), id)` — the held transcript listing's refs for that id ([sessions](sessions.md)), or failing that `findTranscript`'s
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
    - client/src/components/PanelChrome.tsx
    - client/src/components/QuestionPanel.tsx
    - client/src/components/PlanPanel.tsx
    - client/src/components/MessagePanel.tsx
    - client/src/components/ResumePanel.tsx
    - client/src/components/PermissionBanner.tsx
    - client/src/components/Markdown.tsx
    - client/src/hooks/useSessionChat.ts
    - client/src/hooks/useBackClose.ts
    - client/src/lib/backClose.ts
    - client/src/lib/chatFilter.ts
    - client/src/lib/heldBody.ts
    - client/src/lib/composer.ts
    - client/src/components/ComposerSuggestion.tsx
    - client/src/lib/markdown.ts
  kind: subsystem
  verified: 3b95f4277dd6662b83468f953517b96f9e78802a
-->
