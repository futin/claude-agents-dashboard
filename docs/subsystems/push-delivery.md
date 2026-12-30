# Push delivery — what a push says and where it lands

What each ntfy push carries, the four server-side events, where a tap lands, and which device rings. When a push is sent at all — the predicate,
the AFK gates, the fail directions — is in [push-notify.md](push-notify.md).

## What a push contains

Title `<repo>`, body `<event phrase>`, plus the session's name on a second line when it has one that differs from the repo (`sessionPayload`). No fixed
`Claude Code` title: Lookout's icon and the OS's "from Lookout" line already say where a push came from, and on an Apple Watch the title is most of what
fits. Never question text, plan markdown, tool names, or any transcript content — the dashboard is where content is read. `PredicateContext` deliberately
has no field that could carry it, and a test asserts the visible payload stays clean.

| Event | Body (line 1) |
|---|---|
| `question` | `Question waiting` |
| `plan` | `Plan waiting for review` |
| `permission` | `Permission dialog open` |
| `stop` | `Task finished`, or `Finished — reply window open` on the [reply-window](remote-message.md) hold route |
| `stop` (failed turn) | `Turn failed — <kind>`, `<kind>` from the fixed `failurePhrase` table in `server/lib/notify.ts` (`rate limit`, `API overloaded`, `API server error`, `auth failed`, …; anything else `API error`), tagged `warning` |

`ctx.phrase` and `ctx.tags` are the per-send overrides of this table's default `PHRASE[event]` and `TAGS[event]` lookups — `maybeSend` uses them when given,
so the same `stop` event reads differently depending on which route produced it, without becoming another event type.

A failed turn is told apart from a finished one. When an API error (rate limit, overload, auth or billing, a 5xx) ends a turn, the CLI fires `StopFailure`
**instead of** `Stop` (measured on CLI 2.1.333, 2026-12-03), so `stop-notify-hook.sh` never runs. The dashboard's own `StopFailure` hook,
`scripts/stop-failure-hook.sh`, posts `{sessionId, event: 'stop', failure: <error enum>}` to `POST /api/notify/event`, and the route sends `stop` with
`failurePhrase(failure)` and the `warning` tag — the same `stop` checkbox and gate, no event of its own. Two differences from a finished turn: the
`StopFailure` payload has no permission mode, so the route reads the one the transcript last recorded (`lastSessionPermissionMode`) for `requireAutoMode`,
failing closed when there is none; and the push is sent even mid phone-conversation, because a failed turn leaves no reply in the chat. The enum is only a
lookup key — the route never echoes it — and the hook never reads `last_assistant_message` or `error_details`, which carry the CLI's error text and the API
host. `StopFailure` is fire-and-forget (the CLI ignores the hook's output), so a failed turn never opens the reply-window hold.

`resolveSessionLabelAsync` reads both parts off one row — `findTranscript` for the id, then `buildSessionRowAsync` (`server/lib/session-row.ts`), the builder
`GET /api/sessions/:id/row` uses too — with no liveness probe, no wait sets and none of the list's skips — resolved *after* the predicate passes so the read is
never paid for a push that will not be sent. The builder warms that one transcript's task fold, tail memo, agents fold and subagent verdicts in slices
(#790, #891), so the
`sessionFromRef` it ends in reads only what was appended since instead of folding a whole transcript in one turn. The title is `repo ?? project`, so a worktree
session reads as its main checkout. No scan runs, so a session outside the list's top rows or its lookback still gets its name. An id with no transcript falls
back to its first 8 characters as the title and no name.

## The fifth event: `routine-failed`

`NotifyEvent` has a fifth member, `routine-failed`, for [routines](routines.md): a run that failed (`failed > 0` or an `error`), a `refused` record
whose `why` is not `running`, or a run that is lost. It is not a session event, so it has no hook and no session id and does not go through `maybeSend`: the
server folds the run log and `sendRoutineEvent` (`lib/notify.ts`) delivers. It shares everything that is not session-shaped — the master switch, its own
per-event checkbox (Settings → **Shared › Push notifications › Routine failed**, `NOTIFY_EVENTS` in `lib/settings.ts`), the desk/phone routing and the
transport — and is **exempt from `requireAfk`, `requireRemoteAnswer` and `requireAutoMode`**: those gate interactive sessions, and a 22:00 job has none, so with
the checkbox on it pushes at the desk too. Copy, the once-per-run ledger (`notified.json`) and the tap-through are in [routines](routine-runs.md#notifications);
the click is `<DASHBOARD_PUBLIC_URL>/?view=routines&run=<id>`, and without a public URL the push carries no link.
A settings file saved before Schedules became Routines stores the key as `schedule-failed`; `readStored` carries it over to `routine-failed`, because
`mergeNotify` refuses a whole policy over one unknown key and every switch would read as off.

## The usage events: `usage-limit` and `usage-reset`

Two more members, `usage-limit` and `usage-reset`, push when an account's **5-hour** window reaches 100% (*5-hour limit reached*) and when a window that was
pushed as reached is over (*5-hour limit reset*). The weekly window has no alert. Like `routine-failed` they are not session events: no hook, no session
id, no `maybeSend`. The usage recorder hands every fetch to `onUsageReading` (`lib/usage-alerts.ts`), and `sendUsageEvent` (`lib/notify.ts`) delivers
through the same master switch, per-event checkbox, desk/phone routing and transport, **exempt from `requireAfk`, `requireRemoteAnswer` and
`requireAutoMode`**.

- **Two gates before the checkbox.** The detector only runs while `SHOW_USAGE` is on and **Record usage history** is on: it reads the recorder's
  once-a-minute fetch, so without recording there is nothing to judge (and nothing calls Anthropic while no browser is open). Settings disables both rows and
  says which gate is shut; `/api/settings` carries `usageAvailable` (`SHOW_USAGE`) beside `notifyAvailable` for that.
- **Copy.** *Reached*: `Resets at 14:30.` the same day, `Resets Tue at 09:10.` on another, `No reset time reported.` without one, in the server's local
  time; with extra usage on (`hasExtraUsageEnabled` in that account's own `.claude.json`) it adds *Extra usage is on: you are now billed.*
  *Reset*: *Usage is available again.*, or *Back on plan usage: extra-usage billing stops.* with extra usage on.
- **One push per window, machine-wide.** A window is identified by its `resetsAt` (120 s of jitter allowed, `sameWindow`), and the claim lives in
  `~/.claude/dashboard/usage-alerts-by-account.json` — under the home directory, not the checkout, so a prod and a dev dashboard recording side by side find each
  other's claim and a restart does not re-push. It is written (tmp + rename) before the push goes out, and only once a window has been hit. Two processes
  reading the file in the same second can still both send: there is no lock. The flip side: a second recording dashboard with no topic (a worktree's
  dev server without `.env`) records the hit unpushed and so blocks the other one's push for that window. Record usage history on one dashboard only. If
  the write fails (unwritable directory, full disk) the process keeps the claim in memory, so it still pushes once per window until it restarts.
  Windows without a `resetsAt` cannot be told apart by it, so there a hit counts as a new window once the one on record is over (`resetSent`); one that resets
  and fills again with no reading in between still counts as one.
- **Recorded, not pushed.** A hit seen while the checkbox (or the master switch, or the topic) is off is still recorded, with `pushed: false`. Turning the
  checkbox on mid-window then sends neither *reached* nor, later, *reset*: a reset only ever follows a reached that actually went out.
- **Stale resets are retired silently.** A reset first noticed more than 60 minutes after it happened (server down, recording off) is marked done without a
  push (`RESET_STALE_MS`). A hit with no `resetsAt` measures that hour from the last reading that still saw 100%.
- **Per account.** Every login folder is watched, and the claim file keeps one window per `accountUuid`, so two accounts at their limit push twice and each gets
  its own reset. On a machine that lists two or more accounts the title starts with the account's name: *Personal: 5-hour limit reached*. A
  [removed](accounts.md#removing) account is not listed.
- **An older server beside this one** keeps its claim in `usage-alerts.json`, by e-mail address, and drops every record but its own account's each minute. That
  is why this one has a file of its own. It only reads the old one (`olderRecord`), so a window pushed there is not pushed again after an update; until the
  older server is restarted on this version, a hit or a reset can still arrive twice, once from each.
- A failed fetch is no reading, never 0%: it neither resets nor hits anything.

## The backlog-tick event: `tick-capped`

One more member, `tick-capped`, pushes when a [backlog-tick](routine-runs.md#notifications) job stops grooming because its project's plans awaiting review
reached the cap (`decide` printed `N plans awaiting review (cap N)`). Only a person can clear that cap, by approving a plan on the backlog board, so this
is the one tick state worth a push; open PRs already notify through GitHub. Like the routine and usage events it has no hook, no session id and no
`maybeSend`, and `sendTickCappedEvent` (`lib/notify.ts`) delivers through the master switch, its own checkbox (**Backlog tick blocked**), the desk/phone
routing and the transport, **exempt from `requireAfk`, `requireRemoteAnswer` and `requireAutoMode`**.

- **Where it reads.** backlog-manager's `tick.mjs decide` writes `<tick home>/<encodeURIComponent(root)>/last-decide.json` (`{ at, verdict, caps }`) on
  every run; the tick home is `$BM_TICK_HOME`, else `~/.backlog-manager/tick` (`tickHome` in `lib/tick-caps.ts`, a hand twin of backlog-manager's). The
  dashboard only reads it. A missing home or a malformed file skips that project. A file that could not be read (`EMFILE`), or that is gone right after the pass has seen it, leaves the project's ledger entry
  as it was and is read again at the next pass, so an open episode is not pushed twice (#949).
- **When it checks.** `foldTickCaps` runs inside the routine push fold (`foldForPush`), so on every write to the run log (which is when a tick routine's run
  ends) and on every Routines poll. A pass stats each `last-decide.json` first and reads nothing when none changed since the last pass; a clock throttle
  would drop the pass at the end of the run that hits the cap, which comes seconds after the pass at its start. Only the routines owner checks, so two dashboards on one machine never both push.
- **Capped** is `maxPlans > 0 && planReview >= maxPlans`, the cap read from the file, never assumed. A `--max-plans 0` job never grooms by choice and
  never pushes.
- **Once per episode.** The ledger `<routine state root>/tick-capped.json` holds an entry per capped project; the first capped reading adds it and pushes,
  later ones push nothing, and a reading below the cap (or the project's tick directory going away) deletes it, which re-arms the push. Written (tmp +
  rename) only when it changed, before the push goes out; a failed write keeps the claim in memory, as the usage ledger does.
- **Recorded, not pushed.** An episode first seen with the checkbox, master switch or topic off is recorded `pushed: false`, so turning the checkbox on
  mid-episode sends nothing for it. A capped reading older than 24 h (the server's first start, a disabled job) is recorded the same way.
- **Copy.** `<project> · backlog tick blocked`, `<planReview>/<maxPlans> plans awaiting review — approve one to resume grooming`; the project is the root's
  basename.

## Tapping the notification

ntfy's `Click` header carries `<DASHBOARD_PUBLIC_URL>/?session=<id>`.
A non-ASCII `Title` (a routine's `nightly · lost`) goes out RFC 2047 encoded (`ntfyHeaders` in `server/lib/notify.ts`): Node writes header values
as latin1, so the raw `·` would arrive on the phone as a replacement char.
`client/src/lib/deepLink.ts` consumes that once on load: force the Sessions section, seed
`chatId`, then `history.replaceState` the parameter away. You land in the chat drawer, where
`QuestionPanel`, `PlanPanel`, `MessagePanel` and `PermissionBanner` already render — one tap
from buzz to answerable. A session the saved project filter or the picked account hides, or one older than the poll's lookback, opens too: the
drawer fetches its row from `GET /api/sessions/:id/row` when the poll lacks it, and a link to a session that does not exist opens nothing and leaves
nothing armed (`lib/chatRow.ts`, #421). That last one is why the reply-window `stop` push carries a link at
all: the panel it lands you in is the composer the hold is waiting on.

The `routine-failed` push carries `/?view=routines&run=<id>` instead and lands on Routines › Runs with that run unfolded (see
[view-persistence](view-persistence.md)). A `?view=schedules` link, from a push sent before Schedules became Routines, lands there too.

The usage pushes carry `/?view=usage` and land on the Usage section.

The `tick-capped` push carries `<BACKLOG_BOARD_URL>/` when that is set, landing on the backlog board where plans awaiting review are approved; otherwise
`<DASHBOARD_PUBLIC_URL>/?view=routines`, and no link without either.

The parameter is stripped because session ids churn: a bookmarked or refreshed deep link
would otherwise reopen a drawer for a session that no longer exists. Same reasoning that
keeps `chatId` out of persisted state (`view-persistence.md`).

**`DASHBOARD_PUBLIC_URL` cannot be inferred.** A push is not triggered by a browser request,
so there is no `Host` header to read — the tailnet hostname is what belongs there. Unset, it
stays **empty** and the push still sends, just without a `Click` header.

It briefly defaulted to `http://localhost:<port>` instead, "so the link at least works at the
desk". That silently disabled the two places that handle an absent value: `clickUrl` could
never return `''`, so every push carried a link only the server's own machine could open, and
`sendTest`'s "you never set this" warning became unreachable — the test button reported the
synthesized localhost URL exactly as it reports a configured one. A push exists to reach the
device you are *not* sitting at, so an absent value has to stay distinguishable from a chosen
one rather than be guessed.

**This is the one relaxation of the no-content rule.** The session id and the dashboard's
address leave the machine, inside the link. Neither is work content, but together they point
at where the dashboard lives. On a tailnet-only deployment — the one this was built for —
that pointer is unusable without tailnet access. Expose the dashboard publicly and the
calculus changes.

## Desk routing: which device rings

With an `NTFY_TOPIC_DESK` set, a push raised **while you are at the keyboard** goes to that
topic instead of `NTFY_TOPIC`. Walk away past Settings → **Shared › Remote answers** → "Away after" and it goes back to the
phone. Unset — the default — every push behaves exactly as the rest of this document
describes, including the number of `ioreg` spawns per push.

**Exclusive, never both.** `settings.idleSecs` is already tuned for the remote-answer hooks,
and a double-buzz on every alert is a worse default than the rare missed one: an alert raised
while you are at the desk does not reach the phone if you walk away ten seconds later.

The rule is `atDesk(idleSecs, thresholdSecs)` in `idle.ts` — one predicate, two callers:
`backAtDesk()` releasing held waits, and this routing. The `requireAfk` clause makes the same
comparison itself (`afkClausePasses` in `notify.ts`), so change both. Three cases fall back to the **phone**, all meaning "cannot tell":

| Reading | Routes to | Why |
|---|---|---|
| idle ≥ threshold | phone | you are away — the phone is the point |
| `null` (Docker, non-macOS) | phone | unreadable; the phone works without a browser running |
| `idleSecs === 0` | phone | zero disables the idle gate everywhere else, so it disables this |

**The desk topic has no `NotifyPolicy` of its own** — it mirrors the phone's events. This is
routing, not a second policy, so nothing in `NotifyPolicy`, `DEFAULT_NOTIFY`, `mergeNotify` or
the settings file moved, and there is no migration.

**One `ioreg` per push.** `PredicateContext.readIdle` is a thunk precisely so a policy without
`requireAfk` never pays ~40ms for a reading it will not use. Routing wants the same reading, so
`maybeSend` memoises it as one promise: two consumers, at most one spawn — and still zero when neither wants
it, because `ntfyTopicDesk` is checked before the thunk is touched. `test/notify/notify.test.ts`
counts the calls; deleting the memoisation takes that count to 2.

## Tapping a desk push does nothing, on purpose

The desk push carries `Click: <DASHBOARD_LOCAL_URL>/api/dismiss`, and that page's only job
is to close the tab it arrived in. **The desk notification is an alert, not a deep link** —
it tells you a session needs you; you navigate yourself.

That is a choice, not a limitation, and it is worth knowing why it is not simply "no click
action". ntfy's service worker always acts on a click:

- with a `Click` header it `self.clients.openWindow(r.click)`;
- **without** one it falls to `t?t.focus():…:self.clients.openWindow(o)` where `o` is
  `https://ntfy.sh/<topic>` — it opens its own topic page and leaves that tab behind.

Verified against `https://ntfy.sh/sw.js` on 2026-09-04. So an inert notification is not on
offer; pointing at a self-closing page is the closest thing, and a tap becomes a flash.

The tab can close itself because `clients.openWindow` gives it a single history entry and no
opener, satisfying Blink's rule (`LocalDOMWindow::close`: closable when opened by DOM **or**
the back/forward list has one entry). Confirmed in real use. The page falls back to "You can
close this tab." for an engine that refuses.

**A deep link was built here first, worked, and was removed.** `/api/focus` recorded the
tapped session, the dashboard tab claimed it on a poll and opened that session's drawer, and
the throwaway tab closed — verified end to end. It cost a store, three endpoints, a client
poll and its own failure modes (a stale tab that claimed taps and rendered nothing; two
dashboards racing for one claim), and it still could not bring the dashboard tab to the
front, because a tab opened by `clients.openWindow` has no user activation and
`WindowClient.focus()` requires it. It is in git history (`server/lib/focus.ts`) if the
trade ever looks different.

<!-- docs-sync:
  sources:
    - server/lib/notify.ts
    - server/lib/settings.ts
    - server/lib/config.ts
    - client/src/lib/deepLink.ts
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
