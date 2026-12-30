# Chat panels — what pins over the transcript

How the panels pinned over the chat drawer's transcript are laid out, and each one's own shape: the question, plan, reply and resume composers and
the permission banner. The drawer itself is in [chat.md](chat.md).

The drawer is where [remote answers](remote-answer.md) surface: a pending question
renders as a panel pinned over the transcript's bottom edge, a proposed plan does the same
through `PlanPanel` (see [remote-plan](remote-plan.md)), and a turn-end reply window through
`MessagePanel` (see [remote-message](remote-message.md)). All three stores hold one entry
per session and a session can only be parked on one thing at a time, so in practice at most
one of the three ever renders. A fourth pinned panel is not a hold at all: an ended
`dashboard`-surface session gets the resume composer (`ResumePanel`, see
[spawn-resume](spawn-resume.md#resuming-an-ended-session-resume)), which renders precisely when none of
the three do — nothing pending and the turn over — so it can appear under `MessagePanel`'s
"gone" note as the hand-off. When the process is still alive but this server holds no handle
for it (`Session.processLive`; a restart, an orchestrator run, a pending background Monitor),
the composer is replaced by a `still running` note on the same `qpanel` classes — see
[spawn-lifecycle](spawn-lifecycle.md#processlive-the-live-process-this-server-cannot-signal). Not for a session the desktop app holds.
A session that can go on only as a copy on another account gets one more
`qpanel`, with the [Continue a copy on …](accounts.md#starting-and-continuing) control; where the session itself can go on, `ResumePanel` carries that control.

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
- The transcript's tail can always be scrolled clear of the panel, because a spacer at its end (`.chat-body::after`) keeps 40px of air plus the pinned layer's
  live height, `--pinned-h`. `ChatDrawer` writes `--pinned-h` from a `ResizeObserver` on `.chat-pinned`, so a panel
  appearing, a textarea growing a line and the panel going away all land there; and when
  the reader is already at the tail, the same callback re-pins it. The measurement is
  `offsetHeight`, not a bounding rect: `.shell{zoom}` multiplies the rect but not the layout
  box, and what goes back is a style px. A constant pad was not enough — a composer is taller
  than 40px, so the newest turn sat under it with no way to reach it.
- **The height is a spacer, never `.chat-body`'s own bottom padding.** A box cannot shrink below its padding, so with a panel at its cap the transcript was
  ~55px (phone) or ~61px (desktop) taller than the stack and painted over the foot: the phone showed the lower half of the filter under a question form.
  The spacer is a flex item, so the row gap lands above it too; its height subtracts `--chat-gap`, which each width sets instead of a literal `gap`.
  `test/chat/chat-pinned-pad.test.ts` pins the rules, `test/visual/chat-question.spec.ts` measures the boxes.
- **On a phone the foot is hidden while the question form is expanded** (`.qpanel.ask`): the form usually covers the transcript the foot's filter narrows, and
  it needs the ~80px. The minimised stub does not carry the class, so the foot is back whenever the transcript can be read. From `md` up it always shows.
- One layer rather than five, so the panels keep stacking in normal flow inside it and the
  layer — not each panel — is what caps and scrolls.

## The pinned panels' own shapes

`QuestionPanel`, `PlanPanel` and `MessagePanel` share `PanelChrome`'s head (badge · hint · minimise caret) and the `.qpanel`
paper-plus-hairline body, and only those three minimise. `ResumePanel` draws its own `.qp-head` in a `.qpanel`, with no caret, and `PermissionBanner` is a
`.pbanner` strip with a `.pb-badge`. The badge's tint names the kind of wait, in the tone the row's own
chat button already uses for it — amber "you can act from here" (question), the Task/plan
magenta (plan), green for a turn that finished cleanly (reply window), neutral for a session
that has ended (resume), and mustard for the permission banner, which is a sign rather than a
control since nothing outside that terminal can answer it.

`QuestionPanel`, `PlanPanel` and `MessagePanel` each have three refusal rows above their actions, all `.qp-token`. A 403 `bad token` shows the token field
(`needsToken`; `components/TokenPrompt.tsx`, the one copy every write panel draws, `ResumePanel` included). A 403 `read-only from this network` shows `READ_ONLY_TEXT` from `lib/writeRefusal.ts` (`readOnly`) and no field, because no token was set for
the field to supply ([remote-access](remote-access.md)). Every other failure of a send or dismiss shows its reason in a `.qp-refused` note (`refused`, from
`failedWriteText` in `lib/postWrite.ts`), again with no field: no answer at all, the server's own `{error}` text (the request guard's 403 for a host not in
`ALLOWED_HOSTS` or a cross-site request included), else the status. The typed text and the picks stay. The next answer clears the note, and so do a new reply
id and a session switch, so it never outlives the request it answers. A 404 or 409 is no failure: the panel turns to its gone note. An accepted send or
dismiss clears the token and read-only rows too, and a refusal sets its own and clears the other. A result belongs to the reply it was sent for: when another
reply is on screen by the time the POST ends, `usePendingReply` drops all of it, the phase and the rows included. One thing is kept: an accepted send still
runs `onAccepted`, so the panel lets go of text that did arrive. Text that did not is never erased (#889): [remote-answer](remote-answer.md) for the question
and plan panels' note, [remote-message](remote-message.md) for the follow-up the drawer holds.

- **The three wait panels minimise.** A two- or three-question ask can cover the transcript behind it to the full height of the column — exactly when the
  reader needs to scroll the transcript back to *decide* what to answer. The caret in `PanelHead` collapses `QuestionPanel`, `PlanPanel` or `MessagePanel` to a
  one-line `.qpanel.min` stub (badge + `collapsedSummary()` text + caret, `client/src/lib/panelCollapse.ts`), which uncovers the chat.
  State is **per panel and per ask**: it lives in the panel's own `useState` and is reset on a new pending id. Deliberately **not**
  persisted — a collapsed panel that survived a reload, or outlived the question it was
  hiding, is a wait you can miss. There is no auto-collapse heuristic for the same reason.
- **An unsent draft holds the drawer open (#434).** While any composer it renders holds non-whitespace text — `ResumePanel`'s follow-up,
  `MessagePanel`'s reply, `PlanPanel`'s revision feedback or `QuestionPanel`'s typed "Other" answer (#519; a picked option alone is no draft,
  and neither is text left behind a deselected Other, whose box is gone, #596; `questionDraftHeld`) — Escape, the scrim and Back leave it open, silently, and only ✕ closes it: the job drawer's
  rule (#376, [routines](routines.md)). Each panel reports its own draft through an `onDraft` prop, `false` again once no composer shows the text (sent,
  dismissed, window gone; `replyDraftHeld` in `pendingReply.ts` for `MessagePanel` and `PlanPanel`) or the panel unmounts; the note for text
  that was never sent, left by a plan, a question or a next-step tap, counts too, until its **discard** (#889, [remote-answer](remote-answer.md)); `ChatDrawer` ORs one flag per panel into a `keepOpen` ref, so one panel clearing never releases another's.
  The follow-up counts by itself, whether a box shows it or not: with neither the reply window nor the resume box on screen (the window of a terminal session
  ended, the desktop app took the session, the session is at work, its folder is gone) the drawer shows it in the same `UnsentNote`, until its **discard** or until a box is back
  with the text in it (#945). A dictated take counts as well while it is recorded or transcribed, over a blank box and with no box at all: the
  drawer holds the take itself ([dictation](dictation.md)), so one that loses its box goes on, and one that ends with no text or fails lets the drawer go. The three exits are `useOverlayExit`'s
  (`client/src/hooks/useOverlayExit.ts`), the one copy of the rule for every overlay: it asks the overlay whether it must stay at the moment of the gesture, and
  arms Back again after a refusal, since that press spent the history entry. `test/guards/overlay-exit.test.ts` refuses a second copy. No `window.confirm`: a
  dialog on a phone is worse than a drawer that stays open.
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
  drift from it), and a `read all` fold on the right (`read more` for a plan the server cut,
  which also gets a line saying so — [remote-plan](remote-plan.md); a `Chevron` that flips up when open), over a `--strip-hi` box clipped at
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
  Only the last non-empty line counts, with `**` dropped; it must end in `?` and carry exactly one (outside code spans), and only its last sentence is read.
  It needs an offer trigger (`do you want me to`, `would you like me to`, `want me to`, `should I`, `shall I`, `do you want to`, `would you like to`) with no
  `what/which/where/how/when/who/why` before it. The text after the trigger is the reply: cut at the first top-level `, ` or ` or ` when an ` or ` offers
  a choice (outside code spans and parentheses), nothing at all for a bare `either`/`both`/`one`/`which`, first and second person swapped (`me`↔`you`,
  `my`↔`your`), capitalised. A trigger with nothing after it answers `Yes`, and `What next?`-style questions yield nothing. **Marker**: a session spawned
  with the marker prompt ([spawn](spawn-options.md#the-suggestion-marker-suggestmarker)) ends an offering turn with `<!-- suggest: reply -->`, and the server lifts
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
  reply in the composer to send or edit; typed text it replaces moves to a note ([remote-message](remote-message.md)). The composer, whose placeholder reads "Or write your own reply", is the custom answer, so there is no Other row.
  While the list has rows the `.qp-suggest` chip is not drawn, because the first row replaces it. Tab takes `suggestion` only when the list recommends its first
  row: with `recommended` false the suggestion is a text source's that nothing on screen names, so `visibleSuggestion` drops it and Tab moves focus as usual.

<!-- docs-sync:
  sources:
    - client/src/components/ChatDrawer.tsx
    - client/src/components/PanelChrome.tsx
    - client/src/components/QuestionPanel.tsx
    - client/src/components/PlanPanel.tsx
    - client/src/components/UnsentNote.tsx
    - client/src/components/MessagePanel.tsx
    - client/src/components/ResumePanel.tsx
    - client/src/components/PermissionBanner.tsx
    - client/src/lib/composer.ts
    - client/src/components/ComposerSuggestion.tsx
    - client/src/lib/panelCollapse.ts
    - client/src/lib/pendingReply.ts
    - client/src/hooks/useOverlayExit.ts
    - client/src/hooks/useBackClose.ts
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
